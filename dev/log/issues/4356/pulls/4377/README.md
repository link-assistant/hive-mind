# Why Codex could work for hours and then fail on resume

[Issue #4356](https://github.com/link-assistant/hive-mind/issues/4356) · [PR #4377](https://github.com/link-assistant/hive-mind/pull/4377) · [Recovery instructions](../../../../../../docs/CODEX-SQLITE.md)

The shared file was already unreadable when the tasks logged SQLite 26. The first 16 bytes were `0d0681001b05da050fac0f580f040eb0`. SQLite needs `SQLite format 3` followed by a zero byte at offset zero. The file still contained 20,982 full 4 KiB pages. Page alignment does not establish validity. Other databases in that directory had the expected signature.

## Sequence of events

Times below are UTC as recorded by the reports and solver logs.

| When | Observation and consequence |
| --- | --- |
| Dec 17, 2026 22:29–23:50 | Task `5984e31c` completed with zero warnings. This bounds the observed incident, without establishing the last good write. |
| Dec 17 23:52 through Dec 18 00:09 | Several containers started against one writable directory after the 2.58.0 deployment. Task `e39a8aeb` started at 00:09:53. |
| Dec 18 00:16:11–12 | The [issue table](issue-4356.json) places `4abd702a` at 11.043070, `20857c28` at 11.043584 and `e39a8aeb` at 11.602839. The summary quotes the third timestamp. Two more tasks followed within about a second. Projection failed while inference and tools continued. |
| Dec 18 00:45:59 | Reported file modification time, later than the first failures. The follow-up gives 03:45:59Z for the unchanged file. The discrepancy is unresolved. Neither timestamp identifies the damaging operation. |
| Dec 18 03:29:30–03:30:16 | After 1,565 matching lines, `e39a8aeb` could no longer list history for `thread/resume`. See **e39.log.gz lines 12172 and 12190**. The solver preserved the work as commit `34d387fd`. The incident initially reported a nonzero exit. |
| Dec 18 07:47–09:10 | `d72fabfc` still saw the error. Ten of eleven tracked executions were affected. Eight completed, one failed on resume, and `0428b82c` failed on an unrelated GitHub TLS operation. The first automated attempt generated the [draft metadata](pr4360-metadata.json) and solve log. |
| Dec 18 recheck and 18:43 comment | Version 2.59.1 still mounted the same damaged file. The operator requested stock Codex with configurable task forks, merge and recovery. |
| Dec 18 23:57 through Dec 19 02:49 | Version 2.60.2 failed on the same PR after a reported 105,806,104 input tokens. **ad2.log.gz lines 12691 and 12709** show the same resume error. There are 1,901 matches. |
| Dec 19 07:30–07:36 | Task `47a78e31` was still projecting unsuccessfully. `af472665` failed earlier during a CDN request, before any history access. The [follow-up](comments-4356.json) distinguishes those failures. |

## Causal analysis

1. **Shared exposure.** The [previous design](issue-4248.json) mounted the same directory into all direct and routed tasks. Every redeploy reused the host file. A bad page in that directory therefore affected later containers even when they had done nothing to damage it. Correlated errors alone cannot identify the original writer, filesystem operation or lock failure. [SQLite's corruption guide](https://www.sqlite.org/howtocorrupt.html) lists inconsistent file copies, file replacement during use and faulty locks among possible causes. [WAL](https://www.sqlite.org/wal.html) also requires coherent shared memory and locking. There is no captured trace of a page overwrite, disk failure or concurrent rename here.
2. **Different write and read behavior.** The [stock projection code](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/thread-store/src/local/thread_history.rs) advances a checkpoint with the derived history. A failed projection leaves the rollout ahead of that checkpoint. The two logs show repeated live writer warnings followed by a fatal read. A synthetic paginated rollout with a broken header reproduced `-32603` without a model call. Keeping the same JSONL and moving the bad database aside yielded the original preview. This isolates the read failure from token count, provider and GitHub availability.
3. **Loss of diagnostic detail.** The failing tool returned exit 1. The task summary had no specific signature for a terminal history error and gave the operator no recovery instructions. A substring search for SQLite warnings would also blame the unrelated TLS failure. The new classifier recognizes fatal thread errors and the solver's own failure summary. The human-facing reports use fixed text, excluding paths and arbitrary log content.

## Requirements, design and verification

| Requirement from the issue or comments | Implementation and evidence |
| --- | --- |
| Protect concurrent tasks across direct, Router and local execution | Parent-only baseline plus a writable fork per task. The [mount gate](../../../../../../scripts/verify-mounted-task-backing.mjs) launches direct and routed writers separately and checks the merged result. The [storage tests](../../../../../../tests/issue-4356-codex-sqlite.test.mjs) also cover WAL snapshots, local disposal and resume. |
| Keep stock Codex, default to forks, allow explicit shared mode | Stock [0.179.0](codex.json) was the latest stable release checked. The existing stock image pins and opt-in alternative remain unchanged. The parent chooses the mount with `HIVE_MIND_CODEX_SQLITE_MODE`. No binary patch is needed. |
| Detect invalid history before work, preserve originals and state possible loss | Check the header, sidecars and SQLite pages on the operator, Router and task launch paths. Serialized quarantine leaves healthy stores alone. Tests cover the reported bytes, competing repair attempts, links, damaged pages and verified restore. The [runbook](../../../../../../docs/CODEX-SQLITE.md) covers check, repair, restore, salvage and retry. |
| Merge all task databases and resolve concurrent edits | The parent compares each completed copy to its own baseline inside SQLite. Tests cover unrelated edits, stale writes, deletions, concurrent first use, queue positions, model ordinals, local numeric IDs, projection boundaries and incompatible schemas. [Stock run](stock-recovery.txt) exercised all six stores created by a paginated resume and a final resume from the merged store. |
| Report the database error with a remedy | [Regression tests](../../../../../../tests/issue-4356-codex-failure.test.mjs) exercise signature extraction and solver guidance. The original classification of the fixture was `tool-failure`. Both archived fatal log tails now classify as `codex-thread-history-notadb`. The same guidance reaches single and batched incidents and Telegram. |
| Investigate alternatives, document uncertainty and report upstream | See the comparison below and [the upstream reproduction, workaround and code suggestions](https://github.com/openai/codex/issues/52732#issuecomment-7863874889). Opt into `HIVE_MIND_CODEX_SQLITE_DEBUG=1` to correlate file sizes, validation and snapshot/merge events with new failures. Capture filesystem errors and the affected set before any offline salvage. |

The [sub-issue listing](sub-issues.json) was empty. The related task incidents, mount history and earlier draft are evidence. The two independent network failures are outside the database incident.

## What happens when two forks disagree

- The [online backup API](https://www.sqlite.org/backup.html) captures committed pages, including WAL changes. Copying a live main file alone can miss commits. The parent serializes maintenance and writes each host database under a SQLite transaction. Advancing the baseline after each successful database lets a kept task resume without reapplying earlier work.
- Compare rows by primary key and unchanged values against the baseline. A task deletion requires an unchanged predecessor. Preserve unrelated field edits. For competing changes prefer a newer stock timestamp, with merge order breaking ties or resolving unversioned values. Attachment identity uses the stock unique tuple. Append log records with new host IDs. Map turn facts through the rollout and turn ID. For queue and model slot collisions preserve both keys and allocate free slots after the existing sequence. Queue triggers maintain the host revision.
- Handle the [history tables](https://github.com/openai/codex/tree/rust-v0.179.0/codex-rs/state/thread_history_migrations) as one projection per thread. An incoming checkpoint wins if it changed and covers at least as many rollout bytes. Move its children together. This assumes one durable, append-only rollout per thread, protected by the existing writer locks. An unrelated or truncated rollout needs manual review.
- A per-database transaction cannot make several independent files atomic. A crash between host commit and baseline replacement can require reconciliation, especially for appended logs. A missing file, validation failure or incompatible schema retains the fork. Never guess a migration from task-supplied SQL. A private copy still needs reliable storage. Disk usage grows with retained tasks, and history absent from every backup and rollout cannot be reconstructed.

## Alternatives and reproducer

Serializing entire Codex runs would sacrifice concurrent solves. An empty SQLite store for every launch avoids copying but loses access to existing indexes and metadata. The [stock experiment](../../../../../../experiments/issue-4356/resume.sh) tests the narrower alternative of recreating just history from rollouts, then runs the fork and merge path. The [SQLite session extension](https://www.sqlite.org/sessionintro.html) can capture changes on instrumented connections. Stock Codex owns its connections and its numeric IDs need application-level reconciliation. Hive Mind can instead compare snapshots using Node's built-in SQLite support. The [recovery extension](https://www.sqlite.org/recovery.html) can salvage fragments from a damaged file with no intact backup, but recovered content needs human review.

Run from the checkout with a stock Codex executable, Bash, Node and jq. The script creates disposable homes and uses a loopback provider without credentials. It verifies the first error, original preview after repair, two task previews and final resume.

```bash
CODEX_BIN="$(command -v codex)" bash experiments/issue-4356/resume.sh
node tests/issue-4356-codex-sqlite.test.mjs
node tests/issue-4356-codex-failure.test.mjs
```

## Evidence index

- `issue-*.json` and `comments-*.json` contain the incident, follow-ups and related reports. `initial-feedback.json` records the initial empty PR discussion. [Task comments](task-comments.json) link the two published, sanitized logs on the affected PR.
- `e39.log.gz` and `ad2.log.gz` are the public solver logs from gists `1d9d5bfb3868c84bb6085cea2d27c986` and `d2797c53d657544255e9a636d31d08cd`. `solve.log.gz` records the earlier draft attempt. Network addresses were redacted. Line numbers refer to decompressed text. For example, `gzip -dc e39.log.gz | sed -n '12172p;12190p'` shows the two error forms.
- [First reproduction](stock-resume.txt), [recovery and merge](stock-recovery.txt) and [upstream report](upstream.txt) capture the controlled experiment and its publication. The remaining host-only start-command logs were represented by counts in the issue. No private operator database, credentials or session rollouts are included.
