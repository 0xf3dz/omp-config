# Neon

This extension sends `@neon` and `@neon high` prompts directly to Gemini Neon through `agy` and shows subagent activity in the OMP Agent Hub.

## Requirements

- [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`)
- [`uv`](https://docs.astral.sh/uv/)
- `agy` signed in with access to Gemini Neon

## Install

Use only in trusted projects. The `@neon` tag lets `agy` use tools without approval.

From the repository root, run:

```bash
bash extensions/neon/install.sh
```

The installer links `index.ts`, `neon.py`, `neon_agents.py`, and `render_frames.jxa` into `~/.omp/agent/`. Keep the checkout in place and restart OMP.
If any target file already exists and is not linked to this checkout, move it to a backup location before running the installer.

## Use

- Start a prompt with `@neon` for medium effort or `@neon high` for high effort.
- The extension sends tagged prompts directly to `agy` without a request to the selected OMP model.
- The Python bridge maps each OMP session to one `agy` conversation in `~/.omp/agent/mcp/neon-sessions/`.
- Press `Ctrl+S` to open the Agent Hub and `Enter` to inspect a subagent.
- The status line shows the current phase and total time. A checklist appears when Neon supplies a plan.
- After three minutes without progress, OMP shows a warning and a countdown. Each progress event resets the 560-second timeout.

## Optional MCP server

Direct `@neon` tags do not require an MCP server.
To let the selected OMP model call Neon as an MCP tool, add this entry to `mcpServers` in `~/.omp/agent/mcp.json` (replacing `/home/user` with your home directory) and restart OMP:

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
