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

## Candidate checks

|Revision|Reproduction and outcome|Evidence still needed|
|---|---|---|
|f7862deb1|Overlapping integer IDs forced repeated scans of the baseline. Indexed mapped lookups and the forked settlement process passed 34 focused storage cases.|Interrupted publication, retained copies and cross-version inventories|
|1881b4dc1, 07d86fe83|Rejected capture, missing pages and uncertain writes are distinct from child or API success. Comment, sweeper and capture fixtures passed.|Production summary and terminal receipts|
|745b4b462, 25347f1ca|Free-text merge holds, secondary throttling and DST transitions reproduced with synthetic checks.|Real resets and service outages|
|9b4aed2bc, 89fc768ef, 55755ddec|Real commander with a synthetic Antigravity client. Removed agent distribution rewrites and exercised the upstream build guard.|Installed image and host byte verification|
|99fca78ca, 99584d2df, bea231a61|Eight handoff cases failed before repair. Provider resume checks and the Docker setup exercise passed after repair.|Run both commands with real agents and restart the controller at each boundary|
|7923d7bff, 3cd5e30c2, 21770b9af|50 checkout, 54 limits and 25 resource checks passed. Host bind and VM counters come from separate synthetic samples.|Provider progress and live macOS Docker Desktop measurements|
|dac3dd359, 0575babaa|37 focused restart and resume checks passed. CodeQL run 52614427220 flagged a URL substring assertion at tests/issue-4461-resume.test.mjs line 16. The replacement asserts an exact argument and passed both resume tests.|Repeat security gate and verify runner capacity outcomes|
|f6c48df24, e1604a48e|Binary assets outside build paths, oversized GitHub inputs, agent worktrees and nested repositories tested with local Git. Without child recovery the fixture had no recovery ref and a rejected leaf still published the parent. Both cases passed after the change. The shared ready check rejects a fork-only pointer.|Remote fork PR creation and actual container retention after failure|
|1122afd7b|The audit repair for a disallowed Antigravity server can write the shared Gemini MCP file. It previously truncated the live file. The workspace Playwright writer uses a separate task path. An interrupted repair, changed inode or content, empty file and link now fail without replacing operator input. 64 audit and controller checks passed.|Historical writer attribution requires file events absent from the report. Real handover and operator notification remain unverified.|
|6ecdf7a37, 9c0da22c4|Reproduced two distinct lookup requests folding into one and an obsolete poll snapshot replacing a newer attempt. issue-4461-intake and issue-4461-monitor exercise durable replies, writer contention, replay, stale events and notification time.|Combined real launch, membership delay and recovery with ambiguous Telegram acknowledgements|
|8bf6be6f1, afe0c8563, 67def93d6|Two stale index entries passed quick_check. issue-4461-index detected both, retained a newer WAL row and verified the staged repair. issue-4461-storage covers a lost publication receipt, additive schema compatibility and retry accounting.|Cross-release native databases, repeated abrupt host loss, unresolvable schema changes and actual disk exhaustion|
|926c744ac|Fake clock exercises multi-message cost, pacing, separate retry counters and persisted cooldown. 114 targeted Telegram checks passed.|External account and adapter verification under live throttling|
|474e805ec, 47dd340b3, c8bfa21b9|Removed blocking setup, pull and resource reads. Held a probe across multiple heartbeat intervals. issue-4461-intake checks lag telemetry, single in-flight probe and actual disk and heap fields. 44 targeted checks passed.|Measured limits under sustained production concurrency|
|6d5b37acb, a76c58d83, c0f46ccc8|The competing cancellation writer previously held the event loop until SQLite failed at five seconds. fix-dependabot-ci-4457 now releases at 100 ms and admits a single owner. X journal, restart, cooldown, startup rotation and exit flushing passed 36 checks.|Production contention and worker eviction|
|605b88469|The mandatory lint pass scanned 513 modules from three entries. 68 tests included alias, wrapper, suppression, busy wait, import graph and CI gate cases. The runner ignores inline overrides. Final synchronous writes are confined to exit drains.|Static inspection cannot prove an arbitrary function or external dependency has bounded runtime. Concurrent runtime checks remain necessary.|
|7722b4197|Reproduced interrupted preparation and lost acknowledgement with a disposable HOME. issue-4461-fix-checkpoint reopens both modes after termination during CI, re-enters initial and final repairs with the last checkout and agent ID, and recognizes a completed update. 56 focused checks passed, including exhausted repair budgets and both failures.|Live retained-container, remote dispatcher and concurrent external mutation evidence. A missing child receipt and missing agent identity block replay. Direct runs without an isolation identity do not infer continuation from matching arguments.|
|713105111|fix-dependabot-ci-4457 reproduced cancellation on protected branches and stale queued outcomes. 82 checks passed across the updater and coordinator. Rechecked owned cancellations before and after solve. A successful rerun request still reports pending until the provider returns successful checks for that base and SHA.|Actual protected bases and permission failures. Lost write acknowledgements are not proof of ownership. Protection that cannot be ruled out leaves CI enabled.|
|31c1981f9|issue-4461-monitor reproduced a completed launch counting against capacity. 24 checks passed including explicit resume, two pending finalizations and five live tasks. Unknown legacy exits still require a probe.|Compare heartbeat, queue, Telegram and manager on a deployment with pending cleanup.|
|1bd6a795f|issue-4461-gate covers a confirmed durable checkpoint before copy and release, same-name replacement, lost replies, wrapper expiry and distinguishing acceptance from actual CLI entry. 29 checks passed. The Docker workflow also uses a Node entry receipt.|Real manager interruption and volume isolation on both image modes, Desktop and remote hosts.|
|39f989edd|issue-4461-concurrent holds a real SQLite writer against a fork merge, stalls the Docker and membership adapters and polls Telegraf again. The addressed queue command ran, one release was observed and the two notices survived worker restart. Before the change both results used new sends. Both now edit their own confirmed replies, leaving zero pending deliveries. 58 checks passed. Local peak heartbeat delay in one run was 30.2 ms.|The adapters are synthetic. No production timing, historical causal attribution or live chat receipt is inferred.|
