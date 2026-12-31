# Memory warnings after readiness

On October 8, 2026, [the PR timeline](https://github.com/leaderstat/koz-3/pull/15#issuecomment-6062922882) shows the work summary at 15:08:01 UTC, log at 15:08:26 and readiness at 15:10:58. The [kill notice](https://github.com/leaderstat/koz-3/pull/15#issuecomment-6062928352) followed 17 seconds later. The screenshots in [the report](https://github.com/link-assistant/hive-mind/issues/2809) show why the separate warning suggested a new failure.

A cumulative [cgroup memory.events counter](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory-interface-files) can survive the loss of a child. Observing that counter during completion gives no timestamp for the kill. A successful process exit alone also says nothing about publication.

- Observe changes while running. The first observation records an attempt, publishes the warning as soon as the target resolves and captures the interrupted log range when attachments are enabled. A confirmed replacement gets its own start notice. Keep subsequent heartbeats in Telegram.
- When the first surviving observation comes after a matching successful mergeability decision, omit the new warning and attachment. Never infer readiness from a non-draft PR. Keep previously visible notices editable and reopen reporting on a real interruption.
- Count deltas across attempts in the Telegram edit. Report repeated kills without replaying the same cumulative value every poll.

The late-observation fixture in `tests/issue-2408-oom-recovery-reporting.test.mjs` produced an extra comment before 9d99fd8a5. It now checks zero new comments and two kills in Telegram. The same suite covers failed edits and three consecutive interruptions with separate logs. The historical worker's exact kill time remains unknown.
