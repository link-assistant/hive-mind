---
'@link-assistant/hive-mind': patch
---

Start the CLI with locally installed, pinned dependencies even when both CDNs are down. Retry transient connection failures during standalone startup, service requests and downloads while respecting cancellation and avoiding duplicate writes.
