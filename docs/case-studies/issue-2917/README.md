# Docker queue visibility

[Report](https://github.com/link-assistant/hive-mind/issues/2917) and [candidate](https://github.com/link-assistant/hive-mind/pull/4462).

On October 9 a daemon restart interrupted the root bot and task containers. Four externally resumed Codex workers had live rollouts while the queue displayed zero. A bot-local process search cannot see sibling PID namespaces. The in-memory session list had already lost these tasks. A stale launcher record could report 137 for running work. On [December 19](https://github.com/link-assistant/hive-mind/issues/2917#issuecomment-7876554643), handler traffic and polling errors coexisted with zero tracked sessions. Those counters alone cannot prove a solve was active.

**Reproduced.** The prior snapshot returned zero for one running worker. Revision e9cf11345 uses [Docker container listing and labels](https://docs.docker.com/reference/cli/docker/container/ls/) on the configured daemon. Legacy identity needs an unambiguous launch record and name history. The monitor refreshes the inventory, checks both IDs against local receipts and rejoins eligible work. Labels alone cannot establish a Telegram destination. Untracked work still consumes capacity. The queue separates root handlers, background activity and orchestrator status from solve counts.

Run tests/issue-2917-docker.test.mjs with issue-4439-task-control. The cases exercise restart, stale exit, one-at-a-time admission and recovery of a trusted route. For the original four workers the immutable daemon identities and delivery receipts are missing. No claim of delivery can be made for those workers.
