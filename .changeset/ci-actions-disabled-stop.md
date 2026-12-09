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
