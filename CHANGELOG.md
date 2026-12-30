# Changelog

## Unreleased

### Added

- Edit and resend `@neon` prompts in Tern. Copy a prompt or a Neon reply from the transcript.
- Copy a linked Neon conversation into a separate Antigravity session when you run `/fork` in OMP.
- Add direct `@neon` prompts, persistent `agy` conversations, and subagent activity in the Agent Hub.
- Add the ASD-STE100 prose rules as a reusable skill.
- Add the session-only auto-nudge extension with explicit on, off, and status commands.
- Add provider-timed recovery and 60-second recovery probes when no reset time exists.

### Changed

- Share new messages and images between direct Neon prompts and the selected OMP model on the active branch.

- Show live progress for direct Neon prompts and reset the timeout after each progress event.
- Rename the quota resume commands to `/auto-nudge` and inline the continuation text.
- Organize the repository as personal OMP developer configuration.
- Update Untitled in `extensions/untitled/` with routing recaps and session metrics.
- Replace the GitHub-root installer with a local package link from the checkout.
- Add one Untitled routing recap per prompt with actual model names, turn counts, and tools.
- Replace the recap's fallback surface with a native card and remove the input-area recap.
- Use `omp-config/extensions/untitled/` as the only installed Untitled extension source.
- Retain the `omp-untitled` package identity and existing Git history.

### Migration

- Run `bash extensions/untitled/install.sh` from the checkout to migrate an existing Untitled installation.
- Stop use of the previous remote `curl | bash` installer and GitHub-root plugin source.
- Load auto-nudge through its explicit entry file or the discovery directory.
