---
'@link-assistant/hive-mind': patch
---

Run Codex SQLite maintenance outside the bot event loop and keep composite keys indexed when merging concurrent task histories.

Keep Telegram task updates on one status message, verify completion receipts, and retain stopped Docker work until cleanup is safe. Reconcile older Codex SQLite forks after checking the writer and container identity.
