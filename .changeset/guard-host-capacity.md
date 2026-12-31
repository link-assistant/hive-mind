---
'@link-assistant/hive-mind': minor
---

Report confirmed Docker stop dispatch separately from exit and isolate controller handover checks.

Recover queued commands interrupted by bot shutdown before dispatch. Use start-command 1.2.5 and Agent 0.32.1 in packaged images.

Support optional read-only host metrics over mutual TLS through hive-manager.

Forecast disk and RAM pressure, defer conflicting allocations and pause verified Docker tasks with automatic recovery after stable relief.

Inspect and reconcile retained Codex databases through hive-manager with writer checks, quarantine status and settlement receipts.
