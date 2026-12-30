# Neon

Start a prompt with `@neon` to talk directly to Gemini Neon through the Antigravity CLI (`agy acp`). To let the selected OMP model consult Neon, configure the [optional MCP server](#optional-mcp-server).

## Requirements

- [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`)
- [Bun](https://bun.sh/) for SnapCompact
- [`uv`](https://docs.astral.sh/uv/)
- `agy` signed in with access to Gemini Neon

## Install

Use only in trusted projects. The `@neon` tag lets `agy` use tools without approval.

From the repository root, run:

```bash
bash extensions/neon/install.sh
```

If an existing target file does not link to this checkout, move it to a backup location first.
The installer uses Bun to install SnapCompact and links the extension and Python files into `~/.omp/agent/`. Keep the checkout in place and restart OMP.

## Use

- Start a prompt with `@neon` for medium effort or `@neon high` for high effort.
- The extension sends tagged prompts directly to `agy` without a request to the selected OMP model.
- In Tern, move the pointer over a prompt to select **Copy message** or **Edit & resend**. Use **Copy answer** below a reply.
- **Edit & resend** puts the prompt in the editor. If OMP asks you to confirm the rewind, press Enter to resend or Esc to cancel.
- The Python bridge maps each OMP session to one `agy` conversation in `~/.omp/agent/mcp/neon-sessions/`.
- Press `Ctrl+S` to open the Agent Hub and `Enter` to inspect a subagent.
- The status line shows the current phase and total time. A checklist appears when Neon supplies a plan.
- After three minutes without progress, OMP shows a warning and a countdown. Each progress event resets the 560-second timeout.

## Shared conversation

Use only projects where both providers may receive the conversation. The transfer includes tool results and attached images.

1. Ask the OMP model to propose a change.
2. Send `@neon review the proposal`. Neon receives the prior conversation as SnapCompact images.
3. Send `Apply the corrections` without a tag. The OMP model receives the Neon review as images.

The extension uses OMP's SnapCompact renderer to convert unseen messages on the active branch into PNG pages. It sends original images separately. The transfer excludes private reasoning and progress indicators.

The first direct prompt after the upgrade starts a new Antigravity conversation from the active branch. Later prompts resume that conversation, even after an OMP restart. If the conversation expires or its checkpoint differs from the branch, the extension restores the branch in a new conversation.

If the history exceeds a request limit, the extension sends the newest pages that fit. It gives the model a local path to the complete transfer and original images. A model without image support receives the path only. Use the original text for exact code or punctuation.

### Fork a conversation

Wait for Neon to finish. Run `/fork` to continue in a separate OMP session. If the branch has a matching Neon checkpoint, the extension calls `agy acp` with `session/fork` directly. Antigravity copies the conversation and assigns a new ID. The first direct prompt in the fork sends only the OMP turns since that checkpoint. Later prompts in either session do not change the other conversation.

If the checkpoint is stale or Antigravity cannot fork, the next direct prompt restores the active branch from SnapCompact images. A session with only MCP calls has no direct checkpoint.

## Optional MCP server

Direct `@neon` prompts bypass the Model Context Protocol (MCP) server. Configure this server if you want the OMP model to call Neon as a tool.

1. Replace `/home/user` below with your home directory.
2. Add the `neon` entry to `mcpServers` in `~/.omp/agent/mcp.json`.
3. Restart OMP.

```json
{
  "neon": {
    "command": "uv",
    "args": [
      "run",
      "--no-config",
      "--no-env-file",
      "--no-project",
      "--script",
      "/home/user/.omp/agent/mcp/neon.py"
    ]
  }
}
```

The startup notice `Connected to MCP server: neon.` means that OMP discovered the tool. This step sends no prompt to Gemini.

### What the OMP model sends

For example, tell the OMP model that your app must work offline. Ask it to recommend a search engine. Then send `Ask Neon for a second opinion on your recommendation`.

- On the first call, the model can supply a `history` summary. The bridge keeps the last 2,000 characters.
- On later calls, Neon retains its own conversation. The bridge ignores `history` on resume. The model must include new facts in the question or an attachment.
- The bridge uses `agy -p` for text-only calls and `agy acp` for calls with attachments.
- OMP records Neon's answer as a tool result. The selected model can use it immediately and may summarize it in its reply.

MCP does not automatically transfer the OMP transcript. If a requirement must reach Neon, include it in the delegation request.
