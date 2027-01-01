---
'@link-assistant/hive-mind': patch
---

Run Codex SQLite maintenance outside the bot event loop and keep composite keys indexed when merging concurrent task histories.

Release completed SQLite and credential lock deadlines immediately so repeated maintenance does not retain timers for the full wait period.

Keep Telegram task updates on one status message, verify completion receipts, and retain stopped Docker work until cleanup is safe. Reconcile older Codex SQLite forks after checking the writer and container identity.

Verify queued launch receipts and retry records, preserve command IDs through restarts, and reconcile interrupted memory reports with their original attempt.

Verify Git status, branch identity and remote publication across agent and recovery paths. Respect configured Codex executables and preserve legacy settings when version detection fails.

Reject incomplete provider settings and unverified workflow evidence. Preserve the sanitized cause when Claude credential parsing fails.

Keep Claude runtime inspection read-only. The obsolete runtime switching options now refuse to modify the installed Claude executable. Existing user backups stay in place.
