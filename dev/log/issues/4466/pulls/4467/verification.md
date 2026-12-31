# Evidence for [issue 4466](https://github.com/link-assistant/hive-mind/issues/4466) and [PR 4467](https://github.com/link-assistant/hive-mind/pull/4467)

## What the checks establish

This is an open acceptance ledger. A file exit, an issue closure, a successful merge, a publication receipt and a deployment observation answer different questions. The [source mapping](coverage.md) records owners, controls and outstanding evidence for the two audits, 27 linked decisions, prior reviews, ten merges and 31 task controls. The inherited [execution evidence](../../../4461/pulls/4462/verification.md) and [hosting evidence](../../../4461/pulls/4462/hosting.md) retain their original revisions.

The local controls ran in an isolated Linux checkout with Node 26.15.0. Hosted tests use fresh GitHub Ubuntu 24.04 VMs and Node 24. The selected set at 2038e632e83ec03ee7b6e5afa15464abed99b23b has 1,143 files. For a later head, use the linked PR's checks for that SHA and the run's source-exits artifacts. Each receipt binds to the tested checkout SHA, which on a PR is the synthetic merge commit. The aggregate discovers files independently. Match its test file names to the regressions below. A process exit alone cannot prove a specific live interaction. Keep individual cases open in the absence of receipts.

## Checks and release owners

On December 31 UTC the [passing PR](https://github.com/link-assistant/hive-mind/actions/runs/52908489926/job/163801790416) and [cancelled push](https://github.com/link-assistant/hive-mind/actions/runs/52913145287/job/163817100136) tested tree 35810850761f20818b62d4d861de29f680111027. The push on 4e2ddd3fef757dbe281d74b8471dd267468d5afe used about 54 seconds for setup, 165 for Link CLI and 50 for the 246 recovery cases. Source time rose from about 23m09s to 25m31s. Lines 34950–34951 report 1,141 passes and then cancellation 31 ms later. The job consumed its 30 minutes. The last file was not shown to be stuck. [Pipeline Status](https://github.com/link-assistant/hive-mind/actions/runs/52913145287/job/163829444738) correctly failed.

- The source profile and runner supply the default manifest for both events. The slower start-to-start observations for each baseline file seed four balanced shards. New files get 1.5 seconds of estimated cost. A removed baseline entry needs an explicit reviewed change. Dedicated jobs run Link CLI and all named network cases. Fresh VMs isolate HOME, ports, process trees, writable stores, temporary directories and npm state. The jobs share no writable working directory. No source lane receives integration secrets.
- The per-lane budget is 1,200 seconds. Aim for at most 900 seconds including setup, leaving five minutes of margin. Use job step timestamps for checkout and installs, and the receipt's ms and closeMs for runtime and exit-to-close latency. An absent close observation stays unknown. Timings from different runners are observations, not a guarantee. Warm package caches and scarce runner conditions still need independent samples. No timeout was extended.
- Run `node scripts/run-tests.mjs --suite default --list`, `node --test tests/source-shards-4466.test.mjs tests/issue-3785-release-image-gate.test.mjs` and `bash scripts/check-network-recovery.sh`. The controls cover fail-fast disabled, fork permissions, failed exits despite pass text, signal termination, missing, repeated, empty or stale evidence, skipped selection, workflow filters, runner shortage, cancellation and a passing control. Bun remains in test-execution. The privileged integration job requires the default ref, an enabled repository switch and a non-PR event. Confirm the actual default-branch selection after an authorized merge.
- [First run](https://github.com/link-assistant/hive-mind/actions/runs/52936778284/job/163892779780) lines 4444–4451 identified stale agent, commander and formatter pins. [Next run](https://github.com/link-assistant/hive-mind/actions/runs/52937395126/job/163894833826) lines 4430–4443 caught an unreviewed commander archive. The npm integrity, installed 0.31.0 CLI and upstream cf6040b2 agree. The [network run](https://github.com/link-assistant/hive-mind/actions/runs/52937892290/job/163899134293) lines 916–932 detected missing network inventory reviews. The remaining lanes continued. At 849b64d05 the two inventory suites, source selection and release conditions passed 38 local checks. The inventory now includes callback, return and discarded-result sites. The reviewed-operations artifact carries only source paths, line numbers, categories, digests and regression references. It shows which code requires review. It cannot establish that every branch was taken.

### Registry and publication

[Original preflight](https://github.com/link-assistant/hive-mind/actions/runs/52913145287/job/163815596266) lines 265–266 reported accepted writes and HTTP 401 cancelling both sessions. The [new preflight](https://github.com/link-assistant/hive-mind/actions/runs/52937395126/job/163895154189) on effe4ec424285049ec6cff43b0ca586d39d5925b lines 284–290 reported three verified and two unknown. Both cancellation scope requests returned 401 before any upload. The pre-change request trace in the controlled regression included POST. All 28 checks in `tests/release-preflight-2221.test.mjs` passed after the guard. Registry operators still need to verify the publishing identity and scope privately, reconcile outstanding session IDs with the registry, and confirm cancellation on each exact session by HTTP 204 or equivalent operator receipt. Never copy tokens or signed upload locations into the ledger. Do not start more diagnostic uploads without cancellation capability.

The read-only December 31 check found package.json, npm and the [GitHub release](https://github.com/link-assistant/hive-mind/releases/tag/v2.66.0) at 2.66.0. The tag and npm gitHead both resolve to 0076dd113f08b9036d262848cfa8843a9ef8ba85. The gh-pages Helm index at ef13ba2ce06201b16b2a78a9bf00d8e3f64e4d2a lists version and appVersion 2.66.0 with digest ccebe8c624c9d63eae396736ada37d77e712e313d05c8e605284b418dbf40635. Docker Hub returned matching latest and 2.66.0 manifests for amd64 and arm64.

| Image | Manifest digest |
| --- | --- |
| konard/hive-mind | sha256:d3e078d2a74da75adeb84450e905bc24fafeb693bb3b797c61016a8c5bc81b9b |
| konard/hive-mind-dind | sha256:ebc03d34dda9968f2005fccf77c8c9b12a66fac03bce4b09515f835f8ed47504 |

The existing steady-sqlite-maintenance and new parallel-source-checks changesets both request patch releases. The failed push skipped publication. No manual bump, retry, deployment or production mutation was performed. The release owner must match the live main SHA, green checks, version commit, tag, npm and image receipts and chart before attributing a release to this work. The protected default branch cannot be tested with this change until it lands.

## Merge and evidence owners

The [prior auto-merge](https://github.com/link-assistant/hive-mind/pull/4462#issuecomment-8246039634) described PR checks. Local exit at 06:10:03 preceded source job setup. The merge sweeper now keeps the issue and push observations independent, matches repository, base, SHA and run attempts, and edits only its own generated section after rereading the target. No new merge prerequisite was added. Missing publication and deployment receipts remain unverified. At 9ba35de4c the merge, review and sweeper selections passed 58 checks, including the template and registry-manager controls and restart. A read-only replay on the historical merge SHA found five push workflows, the cancelled run, failed Pipeline Status and eight skipped release jobs. No historical comments were edited. A real new merge, bot restart and status receipt remain open.

The [failed upload](https://github.com/link-assistant/hive-mind/pull/4462#issuecomment-8243729518) reports primary stage, block 50, start character 51,274,721 and length 1,045,397. At c0735fce6 `node --max-old-space-size=96 tests/log-evidence-4466.test.mjs` passed both controls. The first used a 32 MiB producer heap and 64 MiB reader heap with backpressure. It observed 537,919,488 bytes, one exit and code 7. The second used virtual short reads, a 1 MiB read limit and an injected primary failure. The partial file was removed and private diagnostics withheld. The tracked earlier session log has only 6,604,799 bytes. The original failing bytes, private retention receipt and authorized retrieval by a second worker remain unavailable. Keep publication blocked and the original notice intact.

The [permission notice](https://github.com/link-assistant/hive-mind/pull/4462#issuecomment-8243686647) names a workflow found in quoted rejection fixtures. Git history from the release to 4eb257092 has no change at that path. The remote accepted the merged tree. Neither fact recovers the disputed invocation's exit or stderr. The dependency and workflow-push-rejection tests passed 14 checks on 2038e632e. Recover the original command receipt and remote audit entry before attributing a denial.

### Failures caught by the aggregate

In [unit 2](https://github.com/link-assistant/hive-mind/actions/runs/52937892290/job/163899134420), lines 382, 500 and 853 showed that Pipeline Status lacked two dependencies and that the workflow was over 1,350 lines. In [unit 4](https://github.com/link-assistant/hive-mind/actions/runs/52937892290/job/163899134387), lines 454–456 caught a second unconditional job and line 2221 caught the network inventory discrepancy. [The verifier](https://github.com/link-assistant/hive-mind/actions/runs/52937892290/job/163902668864) failed as required. The correction at cee67f7ce adds both direct edges, leaves unconditional execution to Pipeline Status, and compacts the workflow. A comparison of parsed YAML confirmed identical remaining job behavior. The 21 focused gate, inventory, cancellation, line-limit and source checks passed.

At d4bb081d529566836819fd3c88136507d30bc310 the delivery, merge, sweeper, review and network inventory selection passed 61 checks locally. The GraphQL query returned published release ID 501932301 and zero deployments on commit 0076dd113f08b9036d262848cfa8843a9ef8ba85. A deployment with an unrelated SHA, incomplete pages or a duplicate ID cannot establish delivery. A later release commit needs separate attribution. The observer only checks a matching generated GitHub notice in configured sweeper scopes. The operator still needs to confirm live bot identity, post-restart edits and actual downstream release channels.

## Manager and history owners

The [fixed snapshot](https://github.com/link-assistant/hive-mind/issues/4461#issuecomment-8187860891) accounts for 190 records. The 11 previous attempts are additional observations. Of 157 zero exits, 105 auto-merged, seven merged and 43 mergeable decisions account for 155. Of the 43, 34 subsequently merged and nine were observed open. Both missing solver decisions remain unknown. Read-only checks confirmed Payel-git-ol/servers PRs 4 and 2 were merged at ea92c4da and f978cda4. Neither result can reconstruct the last worker record for 42bca8c4 or e87b923f.

Of 19 launch failures, 14 removal records conflict with exit-1 archive entries. Preserve both until the launch identity and timestamps can be joined privately, including the earlier 137 at 54d22ce2. The other five include 6c41f37e (write lock), 48297b40 (mount), 93fac942 (storage), ae57c0db and a9e62b28 (history waits). The original storage cause and start receipts are unavailable. The 12 nonzero outcomes include five pre-solver 124s, six code-1 records and one 137 at 53946b31. Two tasks were active. Live exit, victim and subsequent retry decisions require the original worker and daemon records. No historical record was overwritten.

On Linux, node experiments/issue-4461/history-wait.mjs held the shared lock for 305 seconds on disposable data. Two writers and a snapshot completed in 306,766 ms, with 67,203 rows, 2,960 timer ticks and a 114 ms maximum gap. Replay and cleanup passed. This is a controlled queue exercise. The 11 minutes at 2c78f891, the other three delayed exits and the four markerless production pairs remain unresolved. Keep the local 2.63.3 changes until a stock upgrade, settlement checks and rollback succeed on private copies.

## Hosting owners

December 31 read-only GitHub observations cover the current repository identities. They cannot infer earlier token scopes, queue capacity, ordering or successful delivery. The deleted issue returned HTTP 410. Read access to all five comments on links-notation PR 526 is available now. The conversation of universal-translator PR 91 had 37 entries. Confirm actual notice chronology against the missing bot and manager receipts.

| Pull request | Observed merge |
| --- | --- |
| [Memory 223](https://github.com/linksplatform/Memory/pull/223) | 484f1f86a1c39f23d7efe08d81a813dce6bf9db4 |
| [start 291](https://github.com/link-foundation/start/pull/291) | ddf1a46cb9316fdc04f5a167c04b82daf50d521f |
| [links-notation 526](https://github.com/link-foundation/links-notation/pull/526) | 6e6ba6bc28cef09d1a136840b6bdcb8679404c6a |
| [gps_route_tracker_flutter 2](https://github.com/Georgepop/gps_route_tracker_flutter/pull/2) | 9dd34a8c |
| [C++ template 85](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/pull/85) | e611fd2a0e49804e0012375234f2c804d10cd027 |
| [package registry manager 295](https://github.com/link-foundation/package-registry-manager/pull/295) | 256064aae8a31c10e534e61ec49165e5e06d7b69 |
| [universal-translator 91](https://github.com/link-foundation/universal-translator/pull/91) | 033da977ed93fdedc5b1b61a682dc3cb6e4f1a68 |

For #4441, the read-only cleanup preview scanned 2,304 PRs in 149 seconds. It recognized 1,114 stale fixture branches and 272 associated heads. [Rule 21204104](https://github.com/link-assistant/hive-mind/settings/rules/21204104) retained all 1,386. Ownership evidence does not override active work or branch protection.

## Dependency owners

The December 31 public npm metadata and upstream issue states below identify concrete artifacts. Test names are relative to tests unless they name an experiment. Production migration, live accounts, unsupported matrix entries and retirement of local compatibility code still need consumer observations.

| Artifact and gitHead | Upstream report | Consumer evidence and limit |
| --- | --- | --- |
| start-command 1.2.4 · 43df0a37c5e0a5b3f38f5eaea27c766f322b2311 | [307](https://github.com/link-foundation/start/issues/307), [308](https://github.com/link-foundation/start/issues/308) closed | issue-4461-launch-backports and issue-4461-gate cover readiness and identity. Missing deployed launch records. |
| command-stream 4.1.0 · d30b05496a2bbd08fe59887e48a1a130d4cce9f6 | [276](https://github.com/link-foundation/command-stream/issues/276) closed | issue-4292-codex-abort and log-evidence-4466 exercise process attribution and bounded capture. Missing private off-worker retrieval. |
| use-m 8.20.0 · 43c104d0f091b22206bc59c0bf423c789f3d1c59 | [78](https://github.com/link-foundation/use-m/issues/78), [80](https://github.com/link-foundation/use-m/issues/80) closed | issue-4461-use-m covers loader recovery. Verify deployment cache behavior. |
| @link-foundation/anygram 0.6.1 · 1302785ac9ce4f880ac8deefe9af1a87f2b288fa | [12](https://github.com/link-foundation/anygram/issues/12), [14](https://github.com/link-foundation/anygram/issues/14) open | experiments/issue-4461/anygram/cutover.mjs covers offline replay. Keep live failover and rollback open. |
| agent-commander 0.31.0 · cf6040b2f2d05baa561b4380c31643d4655269f9 | [142](https://github.com/link-assistant/agent-commander/issues/142) closed | experiments/issue-4461/commander-monitor.py and pricing controls need matching native billing evidence. |

For @dotenvx/providers 0.3.13 the registry archive integrity matches the lockfile. Its license names Scott Motte under BSD-3-Clause. Registry metadata lists gitHead e6ab6d61810c504ba5b57cf74b0893654a252ba4 without a repository or homepage. The inferred providers repository returned 404 and the dotenvx monorepo commit lookup returned 422. The archive source and regression are pinned. A public source repository or build attestation is still unverified. The operation inventory covers 1,250 tracked files at d4bb081d5. Original provider evidence and exhaustive runtime execution of each returned failure, callback and dependency branch are still open.

## First complete six-lane observation

[PR run 52940062310](https://github.com/link-assistant/hive-mind/actions/runs/52940062310) tested cee67f7ce9ee515de4e7c65f1fb80dff2ed72878 with merge checkout f0052cc651012e9649689623669ecd52960f3464 on December 31. All six jobs started at 09:34:32 UTC on fresh VMs. Setup includes checkout, dependency installation and preloading. The sum of recorded child runtimes excludes discovery and artifact handling.

| Lane | Successful exits | Setup seconds | Child seconds | Job seconds |
| --- | ---: | ---: | ---: | ---: |
| [Unit 1](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163905587486) | 284 | 45 | 281.909 | 331 |
| [Unit 2](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163905587551) | 286 | 56 | 364.261 | 426 |
| [Unit 3](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163905587492) | 286 | 44 | 330.681 | 378 |
| [Unit 4](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163905587418) | 287 | 43 | 273.989 | 321 |
| [Link](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163905587471) | 1 | 46 | 141.594 | 190 |
| [Network](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163905587546) | 1 | 45 | 69.091 | 117 |

Rechecking downloaded receipts against the runner found every selected file once and all exit codes zero. This is the observed PR file-level result for the [control table](coverage.md) at cee67f7ce. The largest exit-to-close interval was 1 ms. hive-manager-4095, hive-manager-archive-4108 and solve-dry-run-4161 took 44.793, 42.151 and 39.676 seconds. The slowest job left 774 seconds of margin. [Bun](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163905587394) passed. [GitHub integration](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163908906371) was intentionally skipped for the PR. The [aggregate](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163908904791) independently verified the receipts and [Pipeline Status](https://github.com/link-assistant/hive-mind/actions/runs/52940062310/job/163909219800) passed at 09:43:15 UTC. See PR checks for subsequent revisions.

### Additional evidence after that revision

- At a718574fc, a narrowed, unrelated or opaque token could no longer authorize an unattended Docker Hub upload. The opaque case previously opened two sessions against a mock. All 28 preflight cases passed.
- At 25020fed5 the synthetic 513 MiB archive took 511 KiB on disk. A separate 64 MiB Node process successfully read 537,919,488 bytes locally. The aggregate now performs this verification on a different Actions VM. Missing, short, oversized and altered fixture controls passed.
- The [Formal AI Draft](https://github.com/link-assistant/hive-mind/actions/runs/52922910272) for this issue ended at lines 16348–16351 without an implementation. Lines 16280–16304 show successful sanitation of a different, 4 MB file and a verified metadata push followed by an incorrect push error. The target ignores *.log. The issue-2613-regressions reproduction failed on the old path. At bb26db592 an explicit attachment excluded by ignore policy pins its verified copy locally and reports the need for private retrieval. The attachment, development log and upload suites passed 21 checks. The original draft attachment and the prior 52 MB file are still unverified.
