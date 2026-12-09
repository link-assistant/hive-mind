---
'@link-assistant/hive-mind': patch
---

Stop CI waits that cannot finish on their own. A new shared CI-state module checks
whether GitHub Actions is disabled for the repository, reads the workflow YAML to see
whether a pull request would trigger CI at all, and classifies checks and runs the same
way in every monitoring path. Disabled Actions and runs waiting for approval now stop
the watch loop, `--auto-merge`, `/merge` and `/fix` at once with a warning that a person
has to act. The warning appears in the console, Telegram and a pull request comment.
Out-of-band runs (`workflow_dispatch`, `schedule`, …) no longer block a pull request,
and queued runs that never start are bounded instead of polled for up to 24 hours.

Refresh the pins that the dependency-freshness gate reported as stale: Node 26.15.0,
Codex CLI 0.175.0, Qwen Code 0.29.8, Gemini CLI 0.73.0, Copilot CLI 1.0.124, Sentry
11.25.0, command-stream 3.1.0, links-notation 0.33.0 and eslint-config-prettier 10.2.0,
plus the lockfile. The OpenCode Zen free-model list drops `tinsel-alpha-free`, which
Zen no longer serves, and adds `muse-ember-1.1-free`.

The models.dev lookup behind the vision-capability check now has one overall deadline (10 s by default, `HIVE_MIND_MODELS_DEV_TIMEOUT_MS` to change it). A stalled models.dev used to keep `solve --only-prepare-command` running after it had finished. That was the intermittent 30 s SIGTERM in `tests/solve-dry-run-4161`.
