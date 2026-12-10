---
'@link-assistant/hive-mind': minor
---

Unify Codex state layout into official `~/.codex/.hive-mind-*` directories, extend one-way provider projection and config audit across all supported tools (`claude`, `codex`, `gemini`, `qwen`, `antigravity`, `agent`, `opencode`), allow Claude API-key/custom provider auth without `.credentials.json`, extend `hive-manager deploy` / backup / doctor checks across all official app folders, fix multi-source mount diagnostics, router sidecar mount resolution/reaping, non-dind task `--privileged` guard, `hive-cleanup` log directory, override flag deduplication, subscription failure signatures, `launch-failed` session event persistence/recovery, and refresh current dependency/catalogue pins (`claude-code` 2.1.341, `codex` 0.176.0, `qwen-code` 0.29.9, `@sentry/*` 11.26.0, OpenCode Zen `flint-v1.1-free`).
