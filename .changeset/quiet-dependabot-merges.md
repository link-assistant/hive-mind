---
'@link-assistant/hive-mind': minor
---

During `--update-all-dependencies`, cancel intermediate Dependabot merge workflows on GitHub Actions and keep CI/CD running on the last successful merge for each base branch. If the last merge fails, restart the previous merge's cancelled runs.
