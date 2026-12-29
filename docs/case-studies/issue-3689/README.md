# Stopping a repository-wide task

[Report](https://github.com/link-assistant/hive-mind/issues/3689) and [candidate](https://github.com/link-assistant/hive-mind/pull/4462).

The screenshot shows an attempt to stop work by repository. The earlier target parser recognized narrower URLs, so chat state could change while the worker continued. [The follow-up](../issue-4267/README.md) also covers pending launches. No timestamped execution trace accompanies the original image.

**Existing fix verified in fixtures.** Match provider, owner and repository first. A repository stop can include its issues and PRs. When operations differ the bot lists explicit stop targets. Otherwise it authorizes each cancellation or isolated stop separately. A targeted command must never pause the chat. tests/test-issue-1871-stop-running-session-by-url.mjs exercises two sessions and verifies separate acknowledgements and results. tests/issue-4439-telegram-links.test.mjs checks linked URLs discovered later. The original operator's permissions and terminal receipts cannot be reconstructed from the screenshot.
