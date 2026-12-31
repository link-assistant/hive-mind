# Evidence for [#4468](https://github.com/link-assistant/hive-mind/issues/4468) and [PR #4469](https://github.com/link-assistant/hive-mind/pull/4469)

## Scope and interpretation

The acceptance ledger includes the following existing tables by reference. Each row retains its own source, code, test, limitations and open obligations. The observations below update only the named checks. Closed issues, merged PRs and simulated delivery confer no additional acceptance. Missing historical data means the outcome remains unknown. A live replay needs the operator's copies, provider access and approval for side effects.

- [#4466, December 31 audits, #4467 and #4461 including the 190 records](https://github.com/link-assistant/hive-mind/blob/494f274156ac6f9a67fa83983254a85938eeab83/dev/log/issues/4466/pulls/4467/coverage.md#L7-L24) with [review evidence](../../../4466/pulls/4467/verification.md) and [dated follow-ups](../../../4461/pulls/4462/verification.md).
- [27 earlier issues, individually](https://github.com/link-assistant/hive-mind/blob/494f274156ac6f9a67fa83983254a85938eeab83/dev/log/issues/4466/pulls/4467/coverage.md#L26-L59) and [per-issue evidence](../../../4461/pulls/4462/sub-issues.md). Hosting owners need controlled repositories with known scopes for each [provider operation](../../../4461/pulls/4462/hosting.md), including [#713](../../../4461/pulls/4462/issue-713.md).
- [Ten merges and twenty source issues](https://github.com/link-assistant/hive-mind/blob/494f274156ac6f9a67fa83983254a85938eeab83/dev/log/issues/4466/pulls/4467/coverage.md#L60-L85) and [original carry-forward details](../../../4461/pulls/4462/carry-forward.md). #4443 has a fresh read-only count below. The other rows still need their original environments, including real billing, TTY, hosted cancellation, wrapper interruptions, upgrade and launch identity cases.
- [All 31 #4440 controls](https://github.com/link-assistant/hive-mind/blob/494f274156ac6f9a67fa83983254a85938eeab83/dev/log/issues/4466/pulls/4467/coverage.md#L87-L123) and [task-control evidence](../../../4461/pulls/4462/task-control.md). The controls remain open wherever real provider, administrator or chat confirmation is missing.

## Candidate observations

Revision dda6028809af71c076023c1c0376b6146af22a27 on Linux, Node 26.15.1, shared memory limit 2,079,809,536 bytes, no accessible Docker daemon. From the repository root in Bash the focused run took 7.015 seconds with 70 passes and zero skips.

```sh
node --test --test-concurrency=1 tests/{issue-4468-*,issue-4466-*,issue-4461-merge-notice,source-shards-4466,log-evidence-4466,issue-4452-inventory,issue-4441-preview}.test.mjs
```

| Requirement | Change and bounded evidence | Outstanding verification and responsibility |
| --- | --- | --- |
| Release handover | [Main run](https://github.com/link-assistant/hive-mind/actions/runs/52969658146) log lines 71338 and 75326 show the missing stop UUID. Lines 71354 and 75342 then show a poll collision. Direct Docker control used an observed outcome event. The experiment now requires matching dispatch and observed delivery, actual exit and no OOM. Each poll case owns a fresh location. See issue-4466-stop and issue-3785-release-image-gate tests. | CI must exercise both images including the failure controls, then repeat after a permitted merge. |
| Publication and notice | [Corrected #4467 notice](https://github.com/link-assistant/hive-mind/pull/4467#issuecomment-8254811205). PR 865b4944eee38d416cef219e38da0ba47a91f7ca passed with image checks skipped. Merged 494f274156ac6f9a67fa83983254a85938eeab83 failed. GitHub release, tag and npm gitHead for v2.66.0 identify 0076dd113f08b9036d262848cfa8843a9ef8ba85. No deployment record found for this merge SHA. | Release owner must reconcile image manifests and architectures, digests, Helm, maps and interrupted receipts before any retry. The minor changeset is pending. The merge-notice tests cannot establish publication or deployment. |
| Registry and real GitHub integration | Main log 24572–24573 returned 401 on cancellation for both images. No upload began in that run. The live integration job requires a non-PR event and explicit enablement. Repository variable lookup returned 404. | Credential owner must verify identity and cancellation scope, reconcile earlier session IDs and document cleanup. No credential or workflow bypass. Live integration remains unverified. |
| #4441 and Formal AI Draft | [Cleanup](https://github.com/link-assistant/hive-mind/actions/runs/52957840333) lines 318–320. December 31 dry run of cleanup-task-fixtures scanned 2,305 PRs and retained 1,114 fixture branches plus 272 PR heads under ruleset 21204104. [Draft](https://github.com/link-assistant/hive-mind/actions/runs/52922910272) line 16306 reports upload failure and 16348–51 report diagnostics only, incomplete_source_observation and exit 5. | Repository owner must reconcile ownership and pending work. No deletions or rule changes. The draft operator still needs to reproduce source visibility and log upload independently. |
| Predictive disk and memory policy | src/pressure, issue-4468-pressure and the issue-2530 Docker experiment cover rate thresholds, emergency action, capacity, immutable identity, ownership and staged recovery. [Configuration, limits, manual operations and rollback](../../../../../docs/HOST-PRESSURE.md). | Engineering needs per-volume attribution for shared mounts, caches and unknown writers and real pressure replays. Operators need physical host measurements and worker activity. VM-only readings cannot prove Desktop safety. |
| December 31 engine shutdown and supervised batches | Manager adoption uses existing execution and Docker generation evidence. Pressure recovery checks eligibility and waits for activity. Empty Gemini files can be backed up and restored through audit-config. See issue-4468-config and pressure tests. | The supplied historical six active workers and five stopped containers require independent logs, boot and remote effects. Full interrupted wrapper, simultaneous CLI and bot, missing container and Desktop recovery verification remains open. Preserve explicit holds. |
| Agent 361 reload | issue-4468-reload drives shutdown with the supplied request and normalized options, a real intake store and simulated launch and Telegram. The queue freezes dispatch and correlates reservation, session and saved request. Manager recover-queue defaults to preview. | A simulated receipt cannot confirm the original Telegram edit, OS signal timing, actual remote launch, PR or merge count. Ambiguous starts require independent execution and remote evidence before retry. |
| Host measurement service | src/host-metrics and experiments/issue-4468-metrics use bounded readings and authenticated TLS. [Native macOS run](https://github.com/link-assistant/hive-mind/actions/runs/53028514272) and Linux disposable credentials exercise probes. See the runbook for budgets. | Host operator must validate actual install, upgrade, rollback, removal, root reachability and service overhead on each target. Unsupported counters remain unknown. |
| Stops, intake and delivery | Stop, queue, log-evidence, source-shard and manager tests exercise controlled equivalents. | Operator needs the running fix and queued stops, 13-command Telegram burst, edit and fallback identities, successful and failed execution records, real OOM ancestry and 52 MB sanitizer input. No attempt to infer receipt from process exit. |
| SQLite comments [incident](https://github.com/link-assistant/hive-mind/issues/4468#issuecomment-8258636819), [copies](https://github.com/link-assistant/hive-mind/issues/4468#issuecomment-8258706256), [rehearsal](https://github.com/link-assistant/hive-mind/issues/4468#issuecomment-8258953518), [offline recovery](https://github.com/link-assistant/hive-mind/issues/4468#issuecomment-8259163407) | src/codex-state validates capacity, checks stopped and active mounts, checks writer ownership and fingerprints again before retirement, and records settlement. issue-4468-settlement, issue-4356 and issue-4461 storage tests include a late write. See measurements below. | Operator reports the offline recovery separately. No access here to the historical markerless pairs, WALs, 13 forks or live machine. Engineering still needs a production-sized concurrent upgrade and resource plateau. |
| Dependencies, network and failure review | Locked launcher 1.2.5 and agent 0.32.1. Dependency pin tests and the updated inventories cover changed paths. Failure inventory compared with main reported 1,276 reviewed files. | File coverage cannot prove every callback, silent result, retry, warning or uncertain write. Engineering needs operation-level controls and provider receipts, unmodified vendor runtime matrix and upstream artifact reconciliation. |

## Settlement rehearsal

Run each mode separately with a 64 MiB JS heap, a fixed 64 KiB payload and 300 iterations. The error mode injects a failure every fifth pass. The driver checks the recovered row, repeat settlement and residue. These are disposable databases.

```sh
node --expose-gc --max-old-space-size=64 experiments/issue-4468-settlement.mjs 300 --control
node --expose-gc --max-old-space-size=64 experiments/issue-4468-settlement.mjs 300
node --expose-gc --max-old-space-size=64 experiments/issue-4468-settlement.mjs 300 --errors
```

| Mode | Parent RSS bytes at 30 → 300 | Heap used bytes at 30 → 300 | Open descriptors | Recovered failures |
| --- | --- | --- | --- | --- |
| Direct control | 62,234,624 → 67,653,632 | 6,094,096 → 6,215,824 | 18 | 0 |
| Merge | 75,124,736 → 83,218,432 | 7,217,680 → 9,005,664 | 19 | 0 |
| Merge with faults | 75,014,144 → 84,844,544 | 7,263,400 → 9,181,936 | 19 | 60 |

At sample points the parent retained zero active child processes and zero exit listeners. Final child peak was 61,816 KiB in the normal case and 61,660 KiB in the fault case. The database stayed at 139,264 bytes. Settlement receipts persist by design. RSS and heap increased even in the control. A bounded plateau has not been demonstrated.

## Handoff

Keep the PR unmerged while acceptance remains open. Only after a verified release provides both host monitoring and pressure control should the control-center maintainer update the existing hive-control-center deployment script alone, use hive-manager and verify access from the root. No change to that repository is part of this implementation.
