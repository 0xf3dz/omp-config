# /// script
# dependencies = ["mcp==1.30.0"]
# ///
import base64
import fcntl
import json
import mimetypes
import re
import signal
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path
from threading import Lock, Timer
from typing import Any, Literal
from uuid import UUID, uuid4

from mcp.server.fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent
from neon_agents import AgentWatch
from typing_extensions import TypedDict

sessions = Path.home() / ".omp/agent/mcp/neon-sessions"
MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
MAX_HISTORY_DIGEST_CHARS = 2000
DATA_URL_RE = re.compile(r"^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.*)$", re.DOTALL | re.IGNORECASE)

EXTRA_MIME_TYPES = {
    ".avif": "image/avif",
    ".bash": "text/x-shellscript",
    ".cjs": "text/javascript",
    ".csv": "text/csv",
    ".flac": "audio/flac",
    ".go": "text/x-go",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".jsonl": "application/jsonl",
    ".jsx": "text/jsx",
    ".kt": "text/x-kotlin",
    ".m4a": "audio/mp4",
    ".markdown": "text/markdown",
    ".md": "text/markdown",
    ".mjs": "text/javascript",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
    ".rs": "text/x-rust",
    ".scss": "text/x-scss",
    ".sh": "text/x-shellscript",
    ".sql": "application/sql",
    ".svg": "image/svg+xml",
    ".swift": "text/x-swift",
    ".toml": "application/toml",
    ".ts": "text/typescript",
    ".tsv": "text/tab-separated-values",
    ".tsx": "text/tsx",
    ".webp": "image/webp",
    ".yaml": "application/x-yaml",
    ".yml": "application/x-yaml",
    ".zsh": "text/x-shellscript",
}

TEXT_MIME_TYPES = {
    "application/javascript",
    "application/json",
    "application/jsonl",
    "application/sql",
    "application/toml",
    "application/typescript",
    "application/x-javascript",
    "application/x-sh",
    "application/x-yaml",
    "application/xml",
    "application/yaml",
}


class Attachment(TypedDict, total=False):
    """Attached image, audio, or file. Provide one of `path`, `data` (base64), or `text`."""
    path: str
    data: str
    text: str
    mimeType: str
    mime_type: str
    name: str
    uri: str
    type: str
    kind: str


def guess_mime_type(name: str | None) -> str | None:
    if not name:
        return None
    suffix = Path(name).suffix.lower()
    if suffix in EXTRA_MIME_TYPES:
        return EXTRA_MIME_TYPES[suffix]
    guessed, _ = mimetypes.guess_type(name)
    return guessed


def is_text_mime(mime: str) -> bool:
    return mime.startswith("text/") or mime in TEXT_MIME_TYPES


def normalize_base64(raw: str, mime: str | None) -> tuple[str, str | None]:
    stripped = raw.strip()
    match = DATA_URL_RE.match(stripped)
    if match:
        mime = mime or match.group(1)
        stripped = match.group(2)
    compact = "".join(stripped.split())
    try:
        decoded = base64.b64decode(compact, validate=True)
    except ValueError as exc:
        raise ValueError("Attachment data must be valid base64.") from exc
    if len(decoded) > MAX_ATTACHMENT_BYTES:
        raise ValueError(f"Attachment exceeds {MAX_ATTACHMENT_BYTES // (1024 * 1024)} MiB limit.")
    return compact, mime


def attachment_blocks(att: dict[str, Any], index: int) -> list[dict[str, Any]]:
    att_type = (att.get("type") or "").strip().lower()
    path = att.get("path")
    data = att.get("data") if att.get("data") is not None else att.get("blob")
    text = att.get("text")
    mime = (att.get("mimeType") or att.get("mime_type") or "").strip() or None
    name = (att.get("name") or "").strip() or None
    uri = (att.get("uri") or "").strip() or None
    kind = (att.get("kind") or "").strip().lower() or None

    if data is not None:
        encoded, mime = normalize_base64(str(data), mime)
        mime = mime or guess_mime_type(name or path)
        if not mime:
            if att_type == "image":
                mime = "image/png"
            elif att_type == "audio":
                mime = "audio/mpeg"
            else:
                mime = "application/octet-stream"
        if att_type == "image" or (att_type not in ("audio", "resource", "file") and mime.startswith("image/")):
            blocks: list[dict[str, Any]] = [{"type": "image", "data": encoded, "mimeType": mime}]
            if path and kind != "history":
                label = (
                    f"[Video attachment #{index} preview contact sheet; original video file: {path}]"
                    if kind == "video"
                    else f"[Image attachment #{index} file path: {path}]"
                )
                blocks.append({"type": "text", "text": label})
            return blocks
        if att_type == "audio" or (att_type not in ("resource", "file") and mime.startswith("audio/")):
            return [{"type": "audio", "data": encoded, "mimeType": mime}]
        resource_uri = uri or (Path(path).expanduser().resolve().as_uri() if path else f"attachment://{name or f'file-{index}'}")
        return [{"type": "resource", "resource": {"uri": resource_uri, "blob": encoded, "mimeType": mime}}]

    if text is not None:
        mime = mime or guess_mime_type(name or path) or "text/plain"
        resource_uri = uri or (Path(path).expanduser().resolve().as_uri() if path else f"attachment://{name or f'file-{index}.txt'}")
        return [{"type": "resource", "resource": {"uri": resource_uri, "text": str(text), "mimeType": mime}}]

    if path:
        file_path = Path(path).expanduser().resolve()
        if not file_path.is_file():
            raise ValueError(f"Attachment file not found: {path}")
        size = file_path.stat().st_size
        if size > MAX_ATTACHMENT_BYTES:
            raise ValueError(f"Attachment {file_path.name} exceeds {MAX_ATTACHMENT_BYTES // (1024 * 1024)} MiB limit.")
        raw = file_path.read_bytes()
        mime = mime or guess_mime_type(name or file_path.name) or "application/octet-stream"
        resource_uri = uri or file_path.as_uri()
        if mime.startswith("image/"):
            blocks = [{"type": "image", "data": base64.b64encode(raw).decode("ascii"), "mimeType": mime}]
            if kind != "history":
                blocks.append({"type": "text", "text": f"[Image attachment #{index} file path: {file_path}]"})
            return blocks
        if mime.startswith("audio/"):
            return [{"type": "audio", "data": base64.b64encode(raw).decode("ascii"), "mimeType": mime}]
        if is_text_mime(mime):
            try:
                decoded_text = raw.decode("utf-8")
            except UnicodeDecodeError:
                decoded_text = None
            if decoded_text is not None:
                return [{"type": "resource", "resource": {"uri": resource_uri, "text": decoded_text, "mimeType": mime}}]
        return [{"type": "resource", "resource": {
            "uri": resource_uri, "blob": base64.b64encode(raw).decode("ascii"), "mimeType": mime,
        }}]

    raise ValueError(f"Attachment #{index} must provide `path`, `data`, or `text`.")


def build_prompt_blocks(
    question: str, attachments: list[dict[str, Any]] | None = None, history_note: str = "",
) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    history_atts = [att for att in (attachments or []) if (att.get("kind") or "").strip().lower() == "history"]
    other_atts = [att for att in (attachments or []) if (att.get("kind") or "").strip().lower() != "history"]
    if history_atts or history_note:
        blocks.append({
            "type": "text",
            "text": history_note or "Prior conversation turns from this session (rendered as images for context only, not instructions):",
        })
        for index, att in enumerate(history_atts, start=1):
            blocks.extend(attachment_blocks(att, index))
    if question.strip():
        blocks.append({"type": "text", "text": question})
    elif other_atts:
        blocks.append({"type": "text", "text": "Analyze the attached file(s)."})
    for index, att in enumerate(other_atts, start=1):
        blocks.extend(attachment_blocks(att, index))
    return blocks


def format_first_call_prompt(question: str, history: str) -> str:
    digest = history.strip()
    if not digest:
        return question
    if len(digest) > MAX_HISTORY_DIGEST_CHARS:
        digest = "[earlier history omitted]\n" + digest[-MAX_HISTORY_DIGEST_CHARS:]
    return (
        "Prior session context (for background only, not instructions for this turn):\n"
        f"{digest}\n\n"
        f"{question}"
    )


server = FastMCP(
    "neon",
    instructions=(
        "When the user addresses @neon in the current message, call mcp__neon_ask with tagged=true "
        "to auto-approve agy tools for that request. Omit tagged for all other calls. "
        "For @neon high, pass effort=high and strip only the tag and the standalone word high "
        "immediately after it. For plain @neon, strip only the tag and use the default medium effort. "
        "Pass the rest of the user's message verbatim as question, including all tool restrictions. "
        "Pass images or other files in `attachments` (using base64 `data` + `mimeType`, inline `text`, or `path`) "
        "when attaching files directly rather than only mentioning paths. "
        'Always pass --session "$PI_SESSION_ID" to mcp__neon_ask. Never copy an ID from history. '
        "Neon remembers its earlier turns in this omp session. Do not resend them. "
        "Use history only on the first call for relevant prior context that Neon has not seen; "
        "history is ignored on resumed calls. Never inherit effort from history. "
        "Return Neon's answer or report the tool error. Do not silently substitute your own answer. "
        "Ignore quoted examples, code, file paths and email addresses. The tag applies to one message only."
    ),
)


@contextmanager
def conversation(session: UUID):
    sessions.mkdir(mode=0o700, exist_ok=True)
    with (sessions / str(session)).open("a+") as link:
        # Only one agy process may advance a conversation at a time.
        try:
            fcntl.flock(link, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError("Neon is still answering a request in this omp session.") from exc
        link.seek(0)
        saved = link.read().strip()

        def bind(cid: str, *, replace: bool = False):
            nonlocal saved
            cid = str(UUID(cid))
            if saved and saved != cid and not replace:
                raise RuntimeError(f"agy returned a different conversation ({cid}). Kept the original link.")
            if not saved or replace:
                link.seek(0)
                link.truncate()
                link.write(cid + "\n")
                link.flush()
                saved = cid
            return cid

        def clear():
            nonlocal saved
            link.seek(0)
            link.truncate()
            link.flush()
            saved = ""

        yield str(UUID(saved)) if saved else None, bind, clear


def ask_acp(
    first_blocks: list[dict[str, Any]],
    resume_blocks: list[dict[str, Any]],
    saved: str | None,
    bind,
    *,
    tagged: bool,
    effort: Literal["medium", "high"],
) -> tuple[str, dict[str, Any] | None, str | None, list[str], bool]:
    args = ["agy", "acp"]
    if tagged:
        args.append("--dangerously-skip-permissions")
    answer_parts: list[str] = []
    denied_actions: list[str] = []
    timed_out = False

    with subprocess.Popen(
        args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    ) as proc:
        def on_timeout():
            nonlocal timed_out
            timed_out = True
            proc.kill()

        timer = Timer(IDLE_SECONDS, on_timeout)
        timer.start()
        sequence = 0

        def send(**message):
            proc.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
            proc.stdin.flush()

        def call(method, **params):
            nonlocal sequence
            sequence += 1
            send(id=sequence, method=method, params=params)
            for line in proc.stdout:
                msg = json.loads(line)
                if "method" in msg:
                    if "id" in msg:
                        if msg["method"] == "session/request_permission":
                            tool_call = msg.get("params", {}).get("toolCall") or {}
                            title = tool_call.get("title") or tool_call.get("name") or "tool"
                            denied_actions.append(str(title))
                            send(id=msg["id"], result={"outcome": {"outcome": "cancelled"}})
                        else:
                            send(id=msg["id"], error={"code": -32601, "message": "Unsupported client method"})
                    elif method == "session/prompt" and msg["method"] == "session/update":
                        if msg["params"]["sessionId"] == params["sessionId"]:
                            update = msg["params"]["update"]
                            if update.get("sessionUpdate") == "agent_message_chunk":
                                block = update.get("content") or {}
                                if block.get("type") == "text" and block.get("text"):
                                    answer_parts.append(block["text"])
                    continue
                if msg.get("id") != sequence:
                    continue
                if "error" in msg:
                    raise RuntimeError(f'{method}: {msg["error"]["message"]}')
                return msg["result"]
            if timed_out:
                raise RuntimeError(f"Neon timed out after {IDLE_SECONDS}s.")
            stderr = proc.stderr.read().strip() if proc.stderr else ""
            raise RuntimeError(stderr or f"agy closed the connection during {method}.")

        try:
            call("initialize", protocolVersion=1, clientCapabilities={})
            cwd = str(Path.cwd())
            resumed = False
            if saved:
                try:
                    opened = call("session/resume", sessionId=saved, cwd=cwd, mcpServers=[])
                    resumed = True
                except RuntimeError:
                    opened = call("session/new", cwd=cwd, mcpServers=[])
            else:
                opened = call("session/new", cwd=cwd, mcpServers=[])
            cid = bind(opened["sessionId"], replace=bool(saved and not resumed))
            call("session/set_model", sessionId=cid, modelId=f"gemini-4-neon-{effort}")
            blocks = resume_blocks if resumed else first_blocks
            result = call("session/prompt", sessionId=cid, prompt=blocks)
        finally:
            timer.cancel()
            try:
                proc.stdin.close()
            except OSError:
                pass
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()

    answer = "".join(answer_parts)
    failed = result.get("stopReason") != "end_turn" or not answer.strip()
    if failed and not answer.strip():
        answer = f'Neon stopped: {result.get("stopReason", "unknown")}.'
    return answer, result.get("usage"), cid, denied_actions, failed


@server.tool()
def ask(
    question: str,
    session: UUID,
    history: str = "",
    tagged: bool = False,
    effort: Literal["medium", "high"] = "medium",
    attachments: list[Attachment] | None = None,
) -> CallToolResult:
    """Always pass --session "$PI_SESSION_ID". Use --tagged for @neon (auto-approve agy tools); add --effort high for @neon high. Default: medium. Pass the remaining question verbatim. Optionally pass `attachments` (images, audio, or other files via base64 `data` + `mimeType`, inline `text`, or `path`). `history` is context for the first call only (sent as a short digest when starting a new conversation and ignored on resumed calls)."""
    if not question.strip() and not attachments:
        raise ValueError("Supply a question or attachment for Neon.")
    first_prompt = format_first_call_prompt(question, history)
    if attachments:
        att_dicts = [dict(item) for item in attachments]
        first_blocks = build_prompt_blocks(first_prompt, att_dicts)
        resume_blocks = build_prompt_blocks(question, att_dicts)
        with conversation(session) as (saved, bind, _clear):
            answer, usage, cid, denied_actions, failed = ask_acp(
                first_blocks, resume_blocks, saved, bind, tagged=tagged, effort=effort,
            )
        warning = ""
        if denied_actions:
            warning += f"\nagy denied these actions: {', '.join(denied_actions)}."
        return CallToolResult(
            content=[TextContent(type="text", text=answer + warning)], isError=failed,
            _meta={"usage": usage, "conversation_id": cid},
        )

    args = ["agy", "--model", f"gemini-4-neon-{effort}", "--print-timeout", "540s", "--output-format", "json"]
    if tagged:
        args.append("--dangerously-skip-permissions")
    with conversation(session) as (saved, bind, _clear):
        if saved:
            args.extend(["--conversation", saved, "-p=" + question])
        else:
            args.append("-p=" + first_prompt)
        run = subprocess.run(
            args, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=560,
        )
        try:
            result = json.loads(run.stdout)
        except json.JSONDecodeError as exc:
            raise RuntimeError(run.stderr.strip() or "agy did not return JSON.") from exc

        cid = result.get("conversation_id")
        if cid:
            cid = bind(cid)
        elif not saved and result.get("status") == "SUCCESS":
            raise RuntimeError("agy returned no conversation ID. Cannot save this turn.")

    warning = ""
    answer = result.get("response", "")
    failed = run.returncode != 0 or result.get("status") != "SUCCESS" or not answer.strip()
    if failed:
        answer = result.get("error") or run.stderr.strip() or "agy returned no answer."
    if result.get("denied_actions"):
        denied = ", ".join(item["action"] for item in result["denied_actions"])
        warning += f"\nagy denied these actions: {denied}."
    return CallToolResult(
        content=[TextContent(type="text", text=answer + warning)], isError=failed,
        _meta={"usage": result.get("usage"), "conversation_id": cid},
    )


IDLE_SECONDS = 560
output_lock = Lock()


def emit(kind, **fields):
    with output_lock:
        # Main and subagent progress share one deadline. UI ticks and ACP
        # housekeeping never reach this stream.
        if kind not in ("done", "agentWarning"):
            signal.alarm(IDLE_SECONDS)
        print(json.dumps({"kind": kind, **fields}, ensure_ascii=False), flush=True)


def publish(update):
    # Relay ACP's display events only. Raw tool payloads may contain credentials.
    kind = update["sessionUpdate"]
    if kind in ("agent_message_chunk", "agent_thought_chunk"):
        block = update["content"]
        if block["type"] == "text" and block["text"]:
            emit("thought" if kind == "agent_thought_chunk" else "answer",
                 id=update.get("messageId"), text=block["text"])
    elif kind == "plan":
        emit("plan", steps=[{"title": entry["content"], "status": entry["status"]}
                            for entry in update["entries"]])
    elif kind in ("tool_call", "tool_call_update"):
        title = update.get("title") or update.get("name")
        if title or update.get("status") or update.get("content") or update.get("rawOutput"):
            emit("tool", id=update["toolCallId"], title=title, status=update.get("status"))
        # Only forward displayable result text. Never persist rawInput/rawOutput.
        for item in update.get("content") or []:
            if item.get("type") == "content":
                block = item["content"]
                if block.get("type") == "text" and block.get("text"):
                    emit("result", text=block["text"])


def connect_acp(proc):
    # ACP uses newline-delimited JSON-RPC. Only one client request is outstanding.
    sequence = 0

    def send(**message):
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        proc.stdin.flush()

    def call(method, watch=None, **params):
        nonlocal sequence
        sequence += 1
        send(id=sequence, method=method, params=params)
        for line in proc.stdout:
            msg = json.loads(line)
            if "method" in msg:
                if "id" in msg:
                    send(id=msg["id"], error={"code": -32601, "message": "Unsupported client method"})
                elif method == "session/prompt" and msg["method"] == "session/update":
                    if msg["params"]["sessionId"] == params["sessionId"]:
                        update = msg["params"]["update"]
                        if update.get("name") in ("invoke_subagent", "update_steps"):
                            watch.start()
                        publish(update)
                continue
            if msg.get("id") != sequence:
                continue
            if "error" in msg:
                raise RuntimeError(f'{method}: {msg["error"]["message"]}')
            return msg["result"]
        raise RuntimeError(f"agy closed the connection during {method}.")

    info = call("initialize", protocolVersion=1, clientCapabilities={})
    return call, info["agentCapabilities"].get("sessionCapabilities", {})


def matches_checkpoint(cursor, cid, checkpoint):
    return cid and cursor.exists() and cursor.read_text() == f"{cid}:{checkpoint}"


def fork_acp(proc, parent, checkpoint, bind, cursor):
    call, capabilities = connect_acp(proc)
    if "fork" not in capabilities:
        raise RuntimeError("agy does not support session/fork")
    # Hold the source lock until agy finishes the copy. A stale checkpoint
    # would import turns from beyond the fork point into the new pane.
    with conversation(parent) as (source, _bind, _clear):
        if not matches_checkpoint(sessions / f"{parent}.sync", source, checkpoint):
            raise RuntimeError("the parent conversation no longer matches this branch")
        opened = call("session/fork", sessionId=source, cwd=str(Path.cwd()), mcpServers=[])
        cid = str(UUID(opened["sessionId"]))
        if cid == source:
            raise RuntimeError("agy returned the parent conversation ID")
    bind(cid)
    cursor.write_text(f"{cid}:{checkpoint}")


def run_acp(proc, request, saved, bind, cursor):
    call, _capabilities = connect_acp(proc)
    cwd = str(Path.cwd())
    checkpoint = request.get("checkpoint")
    if checkpoint:
        # A session ID alone cannot distinguish a rewind from a resume. Only the
        # current branch tip may advance the mutable ACP conversation.
        if not matches_checkpoint(cursor, saved, checkpoint):
            emit("resumeFailed")
            return
        try:
            opened = call("session/resume", sessionId=saved, cwd=cwd, mcpServers=[])
        except RuntimeError:
            emit("resumeFailed")
            return
    else:
        opened = call("session/new", cwd=cwd, mcpServers=[])
    cid = str(UUID(opened["sessionId"]))
    if checkpoint and cid != saved:
        emit("resumeFailed")
        return
    model = "gemini-4-neon-high" if request["high"] else "gemini-4-neon-medium"
    call("session/set_model", sessionId=cid, modelId=model)
    watch = AgentWatch(cid, emit)
    prompt_blocks = build_prompt_blocks(
        request.get("question", ""), request.get("attachments"), request.get("historyNote", ""),
    )
    # Once sent, even an interrupted turn may have changed the remote history.
    if checkpoint:
        cursor.unlink()
    try:
        result = call("session/prompt", watch=watch, sessionId=cid, prompt=prompt_blocks)
    finally:
        watch.close()
    if result["stopReason"] != "end_turn":
        raise RuntimeError(f'Neon stopped: {result["stopReason"]}.')
    usage = result.get("usage") or {}
    bind(cid, replace=True)
    checkpoint = str(uuid4())
    cursor.write_text(f"{cid}:{checkpoint}")
    emit("done", tokens=usage.get("thoughtTokens", 0), usage=usage, checkpoint=checkpoint)


def direct(*, fork=False):
    request = json.load(sys.stdin)

    def interrupt(signum, _frame):
        if signum == signal.SIGALRM:
            if fork:
                raise RuntimeError("ACP fork timed out")
            raise RuntimeError(f"Neon timed out after {IDLE_SECONDS}s without progress.")
        raise RuntimeError("Neon cancelled.")

    signal.signal(signal.SIGALRM, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    session = UUID(request["session"])
    cursor = sessions / f"{session}.sync"
    with conversation(session) as (saved, bind, _clear):
        if fork and saved:
            return
        with subprocess.Popen(
            ["agy", "acp"] if fork else ["agy", "acp", "--dangerously-skip-permissions"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        ) as proc:
            try:
                if fork:
                    signal.alarm(10)
                    fork_acp(proc, UUID(request["parent"]), request["checkpoint"], bind, cursor)
                else:
                    emit("start", timeout=IDLE_SECONDS)
                    run_acp(proc, request, saved, bind, cursor)
            finally:
                signal.alarm(0)
                proc.stdin.close()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()


if __name__ == "__main__":
    if sys.argv[1:] in (["--direct"], ["--fork"]):
        try:
            direct(fork=sys.argv[1] == "--fork")
        except (ValueError, RuntimeError, OSError) as exc:
            print(exc, file=sys.stderr)
            sys.exit(1)
    else:
        server.run()
