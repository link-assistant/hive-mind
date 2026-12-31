# Shared admission for repository commands

[Report](https://github.com/link-assistant/hive-mind/issues/2747) and [candidate](https://github.com/link-assistant/hive-mind/pull/4462).

The screenshot shows a repository fix beginning while Codex work was outstanding. It supplies no launcher records. The follow-up in #4439 traced immediate launches to the separate task and fix handlers. Main already routes both through submitWork. The solve aliases go to the same SolveQueue. Only the hive coordinator bypasses it. Commands that only create an issue do not start a worker.

**Existing fix verified in fixtures.** In tests/issue-4439-task-control.test.mjs, a live Codex worker holds both repository commands. After admission each retains its own binary and publishes the launch identity before dispatch. A repository's operation key distinguishes a task from a fix without allowing a second operation to evade tool capacity.

**Related regression reproduced.** A batch accepted two URLs on the same Telegram update. The last ticket replaced the first, preventing the first launch. Revision da44bd39c separates their reservations and routes. tests/issue-4461-intake.test.mjs launches one, reopens the store, retries the other and cancels it without replaying the first. [Daemon inventory](../issue-2917/README.md) also matters after a restart. A live multi-bot replay and the original queue snapshot are unavailable.
