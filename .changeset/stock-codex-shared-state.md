---
'@link-assistant/hive-mind': minor
---

Use stock Codex by default and share Codex authentication (`~/.hive-mind/codex-auth`), SQLite (`CODEX_SQLITE_HOME`), sessions, archived sessions, thread-writer locks, rollout migrations and audit output across root, Docker tasks and the Router sidecar, in both isolation modes. `--use-router` now replaces only authentication and merges the rest of the Codex config. Keep repository MCP servers, skills and plugins in disposable task homes beside the default Playwright MCP, honoring repository opt-outs without letting a repository change host server commands. Rename the native Codex workflow to `custom-codex-build.yml` and make it a manual fallback: push releases no longer build, pin or publish native Codex variants, and images install the custom adapter only with `HIVE_MIND_BUILD_CUSTOM_CODEX=true`.
