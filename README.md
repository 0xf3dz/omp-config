# Personal OMP configuration

Personal extensions and developer configuration for [Oh My Pi](https://github.com/can1357/oh-my-pi).

## Layout

```text
extensions/
  auto-nudge/     Auto-nudge: session-only continuation after quota failures
  neon/           Shared OMP and Gemini Neon conversations, plus optional delegation
  untitled/       Untitled routing recaps, metrics, and installer
skills/
  asd-ste100-writing/  User-facing prose rules in ASD-STE100 Simplified Technical English
```

## Gemini Neon

Use Neon directly in the current OMP session or ask the selected model to delegate a task.

| Your prompt | Who answers | How Neon receives context |
| --- | --- | --- |
| `@neon review the proposed fix` | Neon, through `agy acp` | The extension sends unseen conversation history as SnapCompact images. |
| `Ask Neon to review the proposed fix` | The OMP model, with Neon's tool result | The OMP model selects the context to send through the optional Model Context Protocol (MCP) tool. |

Use direct prompts only in trusted projects. They let `agy` use tools without approval. Both providers can receive tool results and attached images.

### Install Neon

1. Install [Bun](https://bun.sh/) and [uv](https://docs.astral.sh/uv/).
2. Sign in to the Antigravity CLI (`agy`) with access to Gemini Neon.
3. From the repository root, run `bash extensions/neon/install.sh`.
4. Restart OMP. Keep the checkout in place because the installer links to it.

### Switch models in one conversation

1. Ask the OMP model to propose a fix.
2. Send `@neon high review the fix for edge cases`.
3. Send `Apply the corrections` without a tag. The OMP model receives Neon's review on this turn.

Use `@neon` for medium effort or `@neon high` for high effort. Press `Ctrl+S` to open the Agent Hub. Press `Enter` to inspect a subagent.

Direct prompts work without MCP. The installer leaves your MCP configuration unchanged. See [shared history and limits](extensions/neon/README.md#shared-conversation) and [optional MCP setup](extensions/neon/README.md#optional-mcp-server).

## Untitled installation

1. Clone this repository.
2. Run `bash extensions/untitled/install.sh` from the repository root.
3. Restart OMP and select Untitled Auto.

The installer links `extensions/untitled/` as the single `omp-untitled` plugin. Do not load a second copy with `--extension`.
The extension shows one title-free routing recap after each completed prompt and keeps session metrics in the status bar.
