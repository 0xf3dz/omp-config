#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
agent="$HOME/.omp/agent"
for command in omp bun uv agy; do
  command -v "$command" >/dev/null || { printf 'Install %s first.\n' "$command" >&2; exit 1; }
done

sources=(neon_agents.py neon.py index.ts)
targets=(mcp/neon_agents.py mcp/neon.py extensions/neon.ts)
for i in "${!targets[@]}"; do
  target="$agent/${targets[i]}"
  if [[ -e "$target" || -L "$target" ]] && [[ ! "$target" -ef "$source_dir/${sources[i]}" ]]; then
    printf 'Move %s to a backup location before installation.\n' "$target" >&2
    exit 1
  fi
done

(cd "$source_dir" && bun install --frozen-lockfile --ignore-scripts)
mkdir -p "$agent/extensions" "$agent/mcp"
for i in "${!targets[@]}"; do
  target="$agent/${targets[i]}"
  if [[ ! -e "$target" ]]; then
    ln -s "$source_dir/${sources[i]}" "$target"
  fi
done
legacy="$agent/mcp/render_frames.jxa"
if [[ -L "$legacy" && "$(readlink "$legacy")" == "$source_dir/render_frames.jxa" ]]; then
  unlink "$legacy"
fi
printf 'Restart OMP. Use @neon only in trusted projects. It bypasses agy tool approval.\n'
