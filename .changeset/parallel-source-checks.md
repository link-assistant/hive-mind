---
'@link-assistant/hive-mind': patch
---

Run the source tests in balanced jobs and verify every selected test file exited successfully before releasing.

Report subsequent push checks separately from PR checks and issue closure on GitHub. Avoid starting Docker Hub preflight uploads when cancellation scope is unavailable. Refresh agent and agent-commander to 0.31.0.
