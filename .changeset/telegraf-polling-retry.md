---
'@link-assistant/hive-mind': patch
---

Fix Telegram polling after transient connection errors when Telegraf passes an abort signal without `throwIfAborted()`. Stop retries if polling is cancelled during backoff.
