# URL stops during launch

[Report](https://github.com/link-assistant/hive-mind/issues/4267) and [candidate](https://github.com/link-assistant/hive-mind/pull/4462).

The December 10 screenshot documents the failed repository stop. Later #4439 showed a second failure window between tracking a launch and receiving an execution ID. A parser restricted to issues and PRs let a repository fall through to chat control. A stop that searched only execution records could also miss an existing launch.

**Existing fixes exercised.** Task links use the common hosting parser. The Telegram handler resolves a targeted command before chat controls. The manager resolves both task IDs and hosting URLs. Pending intent survives registration. A failed request cannot by itself establish an operator termination. The tests test-issue-1780-stop-by-url, test-issue-1871-stop-running-session-by-url and issue-4439-task-control exercise these paths. [Multiple matches](../issue-3689/README.md) have separate handling. Raw chat records and the original daemon are unavailable for live verification.
