---
'@link-assistant/hive-mind': minor
---

Failure auto-commits now go straight to the pull request branch (issue #4252). When a run fails, is flagged, killed, runs out of budget or stops making progress, Hive Mind commits the uncommitted work there as a fast-forward with a normal push. Build output, binaries and AI tool state are still filtered out. A separate `recovery/<branch>` branch is used only when a direct commit is impossible (detached HEAD, a merge or rebase in progress, a rejected push), or when you ask for it with `--auto-commit-to-recovery-branch` / `HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH=true`. Usage-limit stops use the same filtered commit. Kill recovery now resumes the pull request the run already opened, so it no longer opens a duplicate.
