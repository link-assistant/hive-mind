---
'@link-assistant/hive-mind': minor
---

Report confirmed Docker stop dispatch separately from exit and isolate controller handover checks.

Recover queued commands interrupted by bot shutdown before dispatch. Use start-command 1.2.5, Agent 0.34.0 and Qwen Code 0.36.0 in packaged images.

Support optional read-only host metrics over mutual TLS through hive-manager.

Forecast disk and RAM pressure, defer conflicting allocations and pause verified Docker tasks with automatic recovery after stable relief.

Inspect and reconcile retained Codex databases through hive-manager with writer checks, quarantine status and settlement receipts.

Reject expired capacity readings after Docker inspection and suppress stale recovery recommendations in hive-manager and Telegram.

Use glob 15.0.15 for Sentry to address both reported advisories while preserving its source map filters.
