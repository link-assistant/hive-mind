# Deployment audit for #4461 and PR #4462

## Timeline (UTC, 2026)

- December 25–29, v2.63.3. Overlapping SQLite writers allocated the same local identifiers. Settlement ran on the polling thread. The reported gap between quick check and metadata merge exceeded the lifetime of the startup gate.
- December 27–28. The deployment reported terminal events more than once and missed evidence after interrupted runs. A clean process exit alone cannot establish that a task succeeded.
- December 29. Two limits requests and two plain commands encountered uncertain membership. Separate launches exited 124 before checkout. The temporary longer wait and private-copy workaround tested setup only.
- December 29, PR validation. Replayed synthetic histories, transport failures, output capture failures, tool and checkout events. [Docker CI](https://github.com/link-assistant/hive-mind/actions/runs/52610298165/job/162798482481) ran setup with stand-in commands. No user commands were replayed.

## Evidence and outstanding verification

Test names below refer to files under tests. Reproduced means the named behavior has a synthetic regression case. Each open observation still requires evidence on the candidate.

|Scope|Evidence|Unresolved|
|---|---|---|
|Deleted issues and conversation reads|Reproduced in merged-pr-sweeper-3356 and issue-4461-comments, including lost acknowledgements|Terminal evidence after cleanup and provider outages|
|Manager and session records, #3723 #3533 #2892 #3530 #2809|Deployment reports missed notices, repeated completion and stale snapshots|Reconcile by attempt, identify child vs main OOM, reboot vs daemon restart, deduplicate and confirm delivered links|
|Checkout and access|Reproduced phase transition and partial output in issue-4461-checkout and repository-network-4419|Live provider progress, failed access and end-to-end edit timing|
|Queue and stop, #4193 #2747 #2917 #4267 #3689|Existing work accounting and task keys|Verify rate-limited admission, repository stops, orphan and concurrent modes after restart|
|Fix coordinator|Reproduced interrupted handoff in issue-4461-fix on three providers|Interrupt each stage of all mode, verify remaining budget and identity|
|Startup and intake|Reproduced setup delay and timeout in experiments/issue-4461/docker-gate.mjs|Restart during handshake, first heartbeat, empty configuration, two durable replies under contention and blocking-call enforcement|
|Codex state|Reproduced mapped-key scan in issue-4461-storage, supervised settlement and failure retention|Cross-version migrations, power loss recovery, integrity and space pressure|
|Distribution and streaming, #4044|Reproduced capture rejection in issue-4292-codex-abort. Upstream CLI checks and commander fixture|Installed integrity, override paths and full dependency error coverage|
|Review, #4031 #4032 #3434 #2843 #4035 #4331 #4219 #2845 #713|Reproduced free-text hold and dependency behavior in issue-4452-review, old notices in issue-4461-comments|Budget exhaustion, placeholder readiness, PR reuse, runner capacity, job URLs and one correct resume instruction|
|Preservation, #3573 #3433 #3656 #3572|Reported lost binary artifacts and scratch gitlinks|Verify nested push reachability, worktree exclusions, binary and dirty resume|
|Limits and resources, #2838 #3048 #3582|Reproduced throttle and DST cases in issue-4461-retry|Filter paths, host and VM store accounting, fair CPU, memory prompts and Telegram pacing|
|Carry-forward from #4453 #4460 #4459 #4296 #4280 #4447 #4443 #4440 #4438 #4436|Synthetic checks cover portions of recovery, command routing and pricing|Full linked acceptance matrices, read-only branch preview and final registered builds|

The local test environment has no Docker socket or live deployment records. CI setup evidence cannot confirm actual delivery, final hosting state or absence of warnings. Keep operational logs, workspace identifiers and credentials out of fixtures.

### Launcher compatibility

[Upstream report 313](https://github.com/link-foundation/start/issues/313) covers start-command 1.2.1 losing verified container start times. The previous 1.1.2 backport reads separate label fields. The new probe reads JSON and verifies ownership but discarded the timestamp during enrichment and again during persistence. The 1.2.1-only backport preserves it in both places. Remove when an unmodified release passes experiments/issue-4271/start-command-list.mjs including status, list, manager round trips and negative ownership controls.
