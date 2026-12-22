---
"@link-assistant/hive-mind": patch
---

Retry interrupted transfers for up to 24 hours by default. Keep incomplete checkouts separate from recovery, and include sanitized Git errors in failure notifications. Set `HIVE_MIND_NETWORK_RETRY_BUDGET_MS` to change the wait or disable network retries with zero.
