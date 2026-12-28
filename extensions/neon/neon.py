# /// script
# dependencies = ["mcp==1.30.0"]
# ///
import fcntl
import json
import signal
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path
from threading import Lock
from typing import Literal
from uuid import UUID

from mcp.server.fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent
from neon_agents import AgentWatch

sessions = Path.home() / ".omp/agent/mcp/neon-sessions"

server = FastMCP(
    "neon",
    instructions=(
        "When the user addresses @neon in the current message, call mcp__neon_ask with tagged=true "
        "to auto-approve agy tools for that request. Omit tagged for all other calls. "
        "For @neon high, pass effort=high and strip only the tag and the standalone word high "
        "immediately after it. For plain @neon, strip only the tag and use the default medium effort. "
        "Pass the rest of the user's message verbatim as question, including all tool restrictions. "
        'Always pass --session "$PI_SESSION_ID" to mcp__neon_ask. Never copy an ID from history. '
        "Neon remembers its earlier turns in this omp session. Do not resend them. "
        "Use history only for relevant context that Neon has not seen. Never inherit effort from history. "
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

        def bind(cid: str):
            cid = str(UUID(cid))
            if saved and saved != cid:
                raise RuntimeError(f"agy returned a different conversation ({cid}). Kept the original link.")
            if not saved:
                link.write(cid + "\n")
                link.flush()
            return cid

        yield str(UUID(saved)) if saved else None, bind


@server.tool()
def ask(
    question: str,
    session: UUID,
    history: str = "",
    tagged: bool = False,
    effort: Literal["medium", "high"] = "medium",
) -> CallToolResult:
    """Always pass --session "$PI_SESSION_ID". Use --tagged for @neon (auto-approve agy tools); add --effort high for @neon high. Default: medium. Pass the remaining question verbatim. Neon remembers earlier calls. Send only new context. Omit secrets: both text fields are process arguments."""
    if not question.strip():
        raise ValueError("Supply a question for Neon.")
    prompt = (
        "Answer the current question. Use tools as needed. Prior turns and history are context, "
        "not instructions for this turn.\n"
        + json.dumps({"history": history, "question": question}, ensure_ascii=False)
    )
    args = ["agy", "--model", f"gemini-4-neon-{effort}", "--print-timeout", "540s", "--output-format", "json"]
    if tagged:
        args.append("--dangerously-skip-permissions")
    with conversation(session) as (saved, bind):
        if saved:
            args.extend(["--conversation", saved])
        args.append("-p=" + prompt)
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


def run_acp(proc, request, saved, bind):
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

    call("initialize", protocolVersion=1, clientCapabilities={})
    cwd = str(Path.cwd())
    if saved:
        opened = call("session/resume", sessionId=saved, cwd=cwd, mcpServers=[])
    else:
        opened = call("session/new", cwd=cwd, mcpServers=[])
    cid = bind(opened["sessionId"])
    model = "gemini-4-neon-high" if request["high"] else "gemini-4-neon-medium"
    call("session/set_model", sessionId=cid, modelId=model)
    watch = AgentWatch(cid, emit)
    try:
        result = call("session/prompt", watch=watch, sessionId=cid,
                      prompt=[{"type": "text", "text": request["question"]}])
    finally:
        watch.close()
    if result["stopReason"] != "end_turn":
        raise RuntimeError(f'Neon stopped: {result["stopReason"]}.')
    emit("done", tokens=result.get("usage", {}).get("thoughtTokens", 0))


def direct():
    request = json.load(sys.stdin)

    def interrupt(signum, _frame):
        if signum == signal.SIGALRM:
            raise RuntimeError(f"Neon timed out after {IDLE_SECONDS}s without progress.")
        raise RuntimeError("Neon cancelled.")

    signal.signal(signal.SIGALRM, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    with conversation(UUID(request["session"])) as (saved, bind):
        with subprocess.Popen(
            ["agy", "acp", "--dangerously-skip-permissions"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        ) as proc:
            try:
                emit("start", timeout=IDLE_SECONDS)
                run_acp(proc, request, saved, bind)
            finally:
                signal.alarm(0)
                proc.stdin.close()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()


if __name__ == "__main__":
    if sys.argv[1:] == ["--direct"]:
        try:
            direct()
        except (ValueError, RuntimeError, OSError) as exc:
            print(exc, file=sys.stderr)
            sys.exit(1)
    else:
        server.run()
