# Issue 713 and the missing link in PR 710

The [report](https://github.com/link-assistant/hive-mind/issues/713) concerns
[PR 710](https://github.com/link-assistant/hive-mind/pull/710) and
[issue 696](https://github.com/link-assistant/hive-mind/issues/696). I compared
the PR's GitHub body revisions, events on both timelines and both attached
solve logs. The log files were retrieved locally with `gh gist view` and
excluded from this report. Only the November execution covers the incident.

## November 11, 2025 UTC

|Time|Evidence|
|---|---|
|08:15:07|The [first run](https://github.com/link-assistant/hive-mind/pull/710#issuecomment-3515521321) started.|
|08:15:23|The draft commit named issue 696.|
|08:15:33–35|The first body revision contained a closing keyword for 696. The issue timeline recorded a cross-reference at 08:15:34. The solver recorded creation at log line 164.|
|08:23:09 and 08:24:11|The worker committed its implementation and documentation.|
|08:25:03|The next body revision retained only an Issue bullet referring to 696. Line 6486 records a full description replacement.|
|08:25:22|GitHub recorded ready for review. The description had lacked a closing keyword for 19 seconds.|
|08:25:53|The solver reverted its setup commit.|
|08:25:55–57|Lines 7305–7307 record the wrapper checking and restoring the closing reference and observing that the PR was already ready. GitHub recorded the restored body at 08:25:56.|
|08:26:02 and 08:27:14|The log comment appeared, followed by the cross-reference from issue 713.|

The [second run](https://github.com/link-assistant/hive-mind/pull/710#issuecomment-4367193071)
occurred on May 3, 2026. No later description revision appears in GitHub's edit history.
On May 11 issue 696 closed at 10:39:57 UTC. PR 710 closed unmerged at 10:40:10 UTC.

## Diagnosis and controls

A full description write discarded the closing keyword. A plain mention can
produce a timeline reference while leaving automatic closure unconfigured.
End-of-run repair allowed a 53-second gap, including 34 seconds after ready.
The available evidence cannot establish what GitHub displayed at the instant
of the report or whether its linkage index had refreshed. No merge occurred
from which to infer automatic closure.

Preserve required references during each rewrite. Recheck after the worker
returns and immediately before merging. If the current description cannot be
read, repaired or verified, hold the merge. A direct ready action by an outside
client can still precede wrapper repair. Protecting that interval independently
requires a hosting-side required check or restricting who may mark a PR ready.

The synthetic case in `tests/pr-issue-link-before-merge-2395.test.mjs` replays
the replacement using an unrelated fixture repository. It verifies preservation
of the new summary, recovery of the original closing reference and no second
edit on the next check. The same suite injects failed reads and writes.
