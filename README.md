# Personal OMP configuration

Personal extensions and developer configuration for [Oh My Pi](https://github.com/can1357/oh-my-pi).

## Layout

```text
extensions/
  auto-nudge/     Auto-nudge: session-only continuation after quota failures
  neon/           Direct Gemini Neon sessions through agy and the OMP Agent Hub
  untitled/       Untitled routing recaps, metrics, and installer
skills/
  asd-ste100-writing/  User-facing prose rules in ASD-STE100 Simplified Technical English
```

## Neon installation

Use only trusted projects. The `@neon` tag lets `agy` use tools without approval.

Install `uv` and sign in to `agy` with access to Gemini Neon.
From the repository root, run `bash extensions/neon/install.sh`. Restart OMP.

- Use `@neon` for medium effort or `@neon high` for high effort.
- Press `Ctrl+S` to open the Agent Hub. Press `Enter` to inspect a subagent.

The extension sends tagged prompts directly to `agy` without a request to the selected OMP model.
The Python bridge links each OMP session to one `agy` conversation in `~/.omp/agent/mcp/neon-sessions/`.
The Agent Hub shows subagent activity from local `agy` logs. Use Neon to direct the subagents.

The installer links the source files from this checkout. Keep the checkout in place.
It leaves your MCP configuration unchanged. Direct tags do not require an MCP server.

### Optional MCP tool

To let the selected OMP model call Neon, add this entry to `mcpServers` in `~/.omp/agent/mcp.json`.
Replace `/home/user` with your home directory. Restart OMP.

```json
{
  "neon": {
    "command": "uv",
    "args": ["run", "--no-config", "--no-env-file", "--no-project", "--script", "/home/user/.omp/agent/mcp/neon.py"]
  }
}
```

## Untitled installation

1. Clone this repository.
2. Run `bash extensions/untitled/install.sh` from the repository root.
3. Restart OMP and select Untitled Auto.

The installer links `extensions/untitled/` as the single `omp-untitled` plugin. Do not load a second copy with `--extension`.
The extension shows one title-free routing recap after each completed prompt and keeps session metrics in the status bar.
