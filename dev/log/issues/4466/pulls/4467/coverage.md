# Acceptance inventory for [PR 4467](https://github.com/link-assistant/hive-mind/pull/4467)

**Open.** The [execution ledger](verification.md) identifies the revision, environment, observed results and external boundaries. Each row below inherits those conditions. The source is the corresponding issue including its comments, or the indicated lines in the December 31 snapshot of the [report](https://github.com/link-assistant/hive-mind/issues/4461) (R), [operator follow-up](https://github.com/link-assistant/hive-mind/issues/4461#issuecomment-8187860891) (A) or [review](https://github.com/link-assistant/hive-mind/pull/4462#pullrequestreview-6556989365) (C). Numbers in C are review points. Regressions are in tests, omitting .mjs or .test.mjs. Check each file in the four unit receipts, including standalone scripts. The network lane separately requires the named lifecycle checks. The last column describes evidence that a green controlled regression cannot supply.

## Original reports and follow-ups

| Source | Responsible component and observation under test | Regression | Open evidence |
| --- | --- | --- | --- |
| R9–11, A117–118 | Hosting and manager distinguish gone, unreadable and incomplete | merged-pr-sweeper-3356, issue-4461-comments, issue-4461-terminal | Earlier page responses, worker decisions and launch IDs |
| R13–24, A44–48, 102, C2 | Monitor matches victim and attempt, saves work and issues separate warnings | issue-4452-memory, issue-4461-interrupt-evidence, issue-4461-workspace-removal, issue-4461-monitor | Actual process trees, two unpushed commits and eight files, notification order, b3b490aa and PR 91 |
| R28–31, 34–85, A54–55, 106–107, 117–121, C4 | Manager correlates nested reconnects, task and attempt verdicts, duplicate completions and delivery | issue-4461-terminal, issue-4461-diagnostics, issue-4461-attempt-log, issue-4461-queue-evidence | Immutable attempt join for all 190 records, overlapping warnings, delivery timestamps |
| R32, 235–240, A104, 136 | Resource sampler and limits rendering distinguish host, VM and cgroup, group activity, retries and throttling | issue-4461-limits, resource-scope-4313, issue-4452-traffic | Concurrent host and daemon readings, original chat and pacing receipts |
| R87–92, 179, A107, 126 | Clone progress, checkout integrity, throttling and remote mutation verification | issue-4461-checkout, issue-4461-progress, issue-4461-git-transport, issue-4452-network | Live per-client phase order, remote branch and label receipts |
| R94–110, A103 | Queue admission, staged fix, stop helper and resume | issue-4461-fix-checkpoint, issue-4461-queue-retry, issue-4461-task-controls | Manager and Telegram stop result at 696573e5 and interrupted real fixes |
| R112–132, 181, 223, A1–16, 121 | Launcher readiness, pre-solver failure, detach and child capture | issue-4461-gate, issue-4461-launch-backports, issue-4461-child-exit, log-evidence-4466 | Five launcher timings, actual supervisor and worker logs |
| R134–158, A52, 57–77, 133–134, C3 | Codex history merge, immutable forks, WAL, migration, quarantine and rollback | issue-4356-codex-sqlite, issue-4461-fork-sync, issue-4461-fork-evidence, issue-4461-history-queue, issue-4461-rollout-migration | Retained ab1d084b, 69f72e05, ece4fe8f and 0c725598 pairs and a deployed upgrade rehearsal |
| R160–169, 178, 180–182, A128–129 | Runtime discovery, unmodified CLIs, reset, cancellation and unknown pricing | issue-4461-dependencies, issue-4461-cli-evidence, issue-4461-pricing, issue-4292-codex-abort | Official supported binary and account observations for every mode |
| R177, A80–96, 127 | Merge prerequisites, no prose veto, accurate Markdown, pending acceptance | issue-4461-merge-guards, issue-4461-merge-notice, issue-4461-merge-verification, merged-pr-sweeper-3356 | New merge, subsequent workflow and receipt on the same generated comment |
| R184–209, C7 | Prior merges, linked issues and separate related work | Tables below and original journals | Keep independent issues separate and confirm deployed cases |
| R211–219, A138–142, C6 | Dependency and failure inventories, package changes, shared upstream contracts | issue-4461-inventory, issue-4452-inventory, issue-4452-capabilities, issue-4461-use-m | Complete live adapter matrix, registry source authority and per-operation fault and cleanup evidence |
| R228–233, A29–40, 46, 53, 104, 135, C1, C5 | Telegram peer discovery, progress failures, single bounded edit, replay, timer fairness | issue-4452-intake-integrity, issue-4452-membership, issue-4452-recovery, issue-4461-lint-contracts, issue-4461-queue-delivery | Independent bot installations, hidden peers, real 409/429/502, old update archive and returned message revisions |
| A15–16, 73–77, 136 | Controller preflight, state handover, identity, private auth and rollback | issue-4452-controller, issue-4452-handover, issue-4461-preflight, issue-4461-image-maintenance | SSH, host and in-root upgrade while workers progress |
| A105, 125–129, 134 | Publication checks hook and toolchain, sanitizer, recovery refs and cleanup | issue-4461-sanitizer, log-evidence-4466, issue-4461-upload-receipts, development-log-publication-4238 | Original block 3 and block 50 bytes, second authorized reader, actual hook and remote audit receipts |

## Linked decisions

The [original decision journal](../../../4461/pulls/4462/sub-issues.md) supplies the implementation commits. Each owner below needs the observed controlled result plus the stated independent evidence.

| Issue | Implementation and regression | Owner and open evidence |
| --- | --- | --- |
| [#4193](https://github.com/link-assistant/hive-mind/issues/4193) | A checking state can be shown during GitHub admission delay · issue-4193-admission.test, issue-4452-recovery.test | Queue and manager · real chat and execution receipts |
| [#2747](https://github.com/link-assistant/hive-mind/issues/2747) | Route queued fix work through task control and admission · issue-4439-task-control.test, issue-4461-intake.test, issue-4452-recovery.test | Queue and manager · real chat and execution receipts |
| [#2917](https://github.com/link-assistant/hive-mind/issues/2917) | Count isolated workers after restart for display and dispatch · issue-2917-docker.test | Queue and manager · real chat and execution receipts |
| [#4267](https://github.com/link-assistant/hive-mind/issues/4267) | Match a repository URL when stopping tasks · test-issue-1871-stop-running-session-by-url, issue-4452-recovery.test | Queue and manager · real chat and execution receipts |
| [#3689](https://github.com/link-assistant/hive-mind/issues/3689) | Address repository-wide work and avoid stopping unrelated tasks · issue-4439-telegram-links.test, issue-4439-task-control.test, issue-4452-recovery.test | Queue and manager · real chat and execution receipts |
| [#4219](https://github.com/link-assistant/hive-mind/issues/4219) | Reconcile active and stale linked PRs before creating another · solve-auto-continue-active-pr-4071.test, issue-4439-discovery.test | Queue and manager · real chat and execution receipts |
| [#4031](https://github.com/link-assistant/hive-mind/issues/4031) | Disregard historical termination notices when measuring new feedback · issue-4031-feedback.test | Queue and manager · real chat and execution receipts |
| [#4032](https://github.com/link-assistant/hive-mind/issues/4032) | Keep exhausted restart budgets terminal and preserve recovery commits · test-auto-restart-budget-2119, failure-auto-commit-direct-to-pr-branch-4252.test | Queue and manager · real chat and execution receipts |
| [#3434](https://github.com/link-assistant/hive-mind/issues/3434) | Leave failed placeholders in draft · issue-3434-readiness.test | Queue and manager · real chat and execution receipts |
| [#2843](https://github.com/link-assistant/hive-mind/issues/2843) | Build continuation commands with the real target across adapters · issue-4461-resume.test | Queue and manager · real chat and execution receipts |
| [#4035](https://github.com/link-assistant/hive-mind/issues/4035) | Retain failing job URLs in restart prompts · issue-4461-resume.test | Hosting · provider head, review and permission receipts |
| [#4331](https://github.com/link-assistant/hive-mind/issues/4331) | Bound recovery on CI capacity failures and unstarted jobs · issue-4091-unstarted-ci-runs.test, issue-4258-merge-blockers.test | Hosting · provider head, review and permission receipts |
| [#3723](https://github.com/link-assistant/hive-mind/issues/3723) | Retain sanitized Codex evidence and correlate killed processes · issue-3723-codex-evidence.test | Recovery · victim, work archive and verified restart timeline |
| [#3533](https://github.com/link-assistant/hive-mind/issues/3533) | Separate reboot evidence from stale snapshots and earlier OOMs · issue-3533-host-interruption.test | Recovery · victim, work archive and verified restart timeline |
| [#2892](https://github.com/link-assistant/hive-mind/issues/2892) | Separate daemon interruptions from proven memory kills · issue-3533-host-interruption.test | Recovery · victim, work archive and verified restart timeline |
| [#3530](https://github.com/link-assistant/hive-mind/issues/3530) | Correlate execution identity, admission and recovery · issue-3530-identity.test, issue-3530-recovery-admission.test | Recovery · victim, work archive and verified restart timeline |
| [#2809](https://github.com/link-assistant/hive-mind/issues/2809) | Suppress obsolete OOM notices after successful readiness · issue-2408-oom-recovery-reporting.test | Recovery · victim, work archive and verified restart timeline |
| [#3573](https://github.com/link-assistant/hive-mind/issues/3573) | Preserve legitimate binary artifacts in recovery · failure-auto-commit-direct-to-pr-branch-4252.test | Recovery · victim, work archive and verified restart timeline |
| [#3433](https://github.com/link-assistant/hive-mind/issues/3433) | Publish nested work before parent refs and retain work on rejection · issue-3433-submodules.test | Recovery · victim, work archive and verified restart timeline |
| [#2845](https://github.com/link-assistant/hive-mind/issues/2845) | Keep merge, draft and resume messages consistent · issue-4461-resume.test | Hosting · provider head, review and permission receipts |
| [#713](https://github.com/link-assistant/hive-mind/issues/713) | Check the actual issue relationship before merge · pr-issue-link-before-merge-2395.test | Hosting · provider head, review and permission receipts |
| [#2838](https://github.com/link-assistant/hive-mind/issues/2838) | Bound agent instructions and admission by cgroup limits and sibling usage · issue-2838-container-budget.test | Resources · paired host, VM and worker samples under load |
| [#3048](https://github.com/link-assistant/hive-mind/issues/3048) | Keep one worker from indefinitely blocking other tool queues · issue-3048-cpu-admission.test | Resources · paired host, VM and worker samples under load |
| [#3582](https://github.com/link-assistant/hive-mind/issues/3582) | Separate CPU usage from load averages · resource-scope-4313.test | Resources · paired host, VM and worker samples under load |
| [#3656](https://github.com/link-assistant/hive-mind/issues/3656) | Resume despite five dirty scratch gitlinks, preserving genuine edits · test-checkout-normalization-4063 | Queue and manager · real chat and execution receipts |
| [#3572](https://github.com/link-assistant/hive-mind/issues/3572) | Exclude agent worktrees from commits and resume checks · failed-recovery-stays-draft-2263.test, test-checkout-normalization-4063 | Queue and manager · real chat and execution receipts |
| [#4044](https://github.com/link-assistant/hive-mind/issues/4044) | Report a capture error once despite apparent child success · issue-4292-codex-abort.test | Recovery · victim, work archive and verified restart timeline |

## Prior reviews and merges

[PR 4453 first review](https://github.com/link-assistant/hive-mind/pull/4453#issuecomment-8150592782) and [second review](https://github.com/link-assistant/hive-mind/pull/4453#issuecomment-8163030549) map to the [carry-forward journal](../../../4461/pulls/4462/carry-forward.md).

| Review and issue | Owner, control and regression | Open evidence |
| --- | --- | --- |
| First 1 and 5, second 4 · #4450 | issue-4452-ci and issue-4452-review check external status, evaluated revision, missing workflow state, pages, other branches and denied vs empty history. test-fix-ci-cd.mjs checks the issue contents. 745b4b462 intentionally supersedes the earlier free-text hold. Real dependencies still block. | Live host permissions, Codacy result and follow-up on the evaluated head |
| First 2, second 5 · #4153 | issue-4452-links and issue-4452-review check typed identity, cross-repository ambiguity and missing pagination evidence. See [body rewrite and watch receipts](../../../4461/pulls/4462/issue-713.md). | Actual repair and deletion events on each provider |
| First 3 and 4 · #4452 | issue-4452-operations and issue-4452-live-links check concurrent commands, restore, ambiguous stop and final links. 800b8de90 retains separate topic and target information. | Reconcile the original queue IDs to Telegram and manager state |
| First 6 · #4427 | issue-4452-memory and issue-4452-recovery exercise survivor vs restart and editable warning receipts. e06857ce0 handles lost acknowledgements. | Victim identity and exact warning and recovery order for each original attempt |
| First 7 · #4388 and #4389 | issue-4452-events separates message 429 from throttling, optional MCP failure from required failure and short topics from conflicting identities. 4ffbf4a7c records incomplete log coverage. | Missing rotated sources, original six fragments, process victim and historical startup delay remain unknown |
| First 8 · #4452 | issue-4452-controller and issue-4452-handover cover staging, ownership, interruption and rollback. fb718b9a3 rejects failed drains. | Compare host, SSH and inside-root receipts, actual runtime versions, root identity and worker progress with a live deployment |
| Second 1 and 2 · #4452 and #4181 | issue-4452-traffic, issue-4452-intake-integrity, issue-4452-membership and issue-4452-adapters exercise callback, topic, reply and business identity, archive boundary, reconnect and late peers. 52a033c30 and 7318b1a61 preserve independent business routes. | Independent installations cannot elect through a shared local journal without shared state. The Bot API cannot enumerate hidden peers. Actual recipient delivery and read status need independent proof. |
| Second 3 · #4452 | issue-4452-progress and issue-4452-worker distinguish typed sleep with no deadline from explicit CI wait and stale progress. | Historical launcher deadlines are unavailable |
| Second 6 · #4457 | [Dependency journal](../../../4457/pulls/4462/README.md) at 713105111 covers poll 16, cancellation ownership and restoration across restarts. | Actual final successful hosted builds per base |
| Second 7 · #4278 | antigravity-4278 and issue-4452-review preserve later supplied counters for one step, cumulative values, aliases and unknown cost. ed5f58f7b covers commander reset evidence. | Native billed planning, resumed and worker totals under the deployed accounts |
| Other review controls · #4448 and #4297 | 918603493 and development-log-publication-4238 check hooks, size, retained objects after pruning, tracked evidence, staged whitespace and a verified local remote. | No off-worker retrieval receipt for retained oversized evidence |
| Other review controls · #3001 | docker-disk-space-diagnostics-3469 and resource-scope-4313 exercise socket and scope failures. | Compare the two actual stores, remote daemon and separate disk images against fresh host samples |
| #4460 · #4458 | Maintenance coordinator · fix-all-4458, issue-4461-fix-checkpoint | Real interruption per phase with branch, repeat and budget receipts |
| #4459 · #4457 | Dependency builds · fix-dependabot-ci-4457 | Final hosted run per base including delayed registration and supersession |
| #4296 · #4293 | Recovery · resume-workspace-4293, issue-4461-branch-proof, issue-4292-codex-abort | Eight original incident classes, process evidence and ambiguous remote refs |
| #4280 · #4278 | Billing · antigravity-4278, issue-4461-pricing | Same-account native and commander billing statements |
| #4447 · #4446 | Quota · adapter-4446, issue-4446-recheck | Live TTY, auth, resource ancestry, wake and edited queue status |
| #4443 · #4441 | Fixture ownership · issue-4441-preview | Read-only preview recorded in verification.md. Protected refs retained. |
| #4440 · #4439 | Controls 1–31 below | See each control |
| #4438 · #4432 and #4437 | Codex history · issue-4461-rollout-migration, issue-4356-codex-sqlite | Private copies and original schema rollback |
| #4436 · #4433 | Manager · hive-manager-launch-4433, issue-3533-host-interruption | Original immutable worker identities and launch and stop times |

## Task controls

[Issue 4439](https://github.com/link-assistant/hive-mind/issues/4439) and [follow-up](https://github.com/link-assistant/hive-mind/pull/4440#issuecomment-8058822529) use the [original 31 control numbers](../../../4461/pulls/4462/task-control.md).

| Control | Implementation and regression | Owner and open evidence |
| --- | --- | --- |
| 1 | telegram-start-stop-command, task-target. test-issue-524-stop-uuid, test-issue-1780-stop-by-url, test-issue-1871-stop-running-session-by-url | Queue · live stop and execution identity |
| 2 | Telegram dispatcher and manager targets. issue-4452-operations, issue-4439-task-control | Queue · live stop and execution identity |
| 3 | pause, stop-request, stop-watch. issue-2530-pause-resume, issue-4439-task-control | Queue · live stop and execution identity |
| 4 | pause. issue-2530-pause-resume | Queue · live stop and execution identity |
| 5 | failure-signature. issue-4439-task-control | Queue · live stop and execution identity |
| 6 | Telegram solve queue and isolation callback. issue-4193-admission, issue-4439-task-control, issue-4452-operations | Queue · live stop and execution identity |
| 7 | Manager task control and targets. issue-4439-task-control | Queue · live stop and execution identity |
| 8 | Telegram dispatcher and session events. test-issue-524-stop-uuid, issue-2530-pause-resume | Queue · live stop and execution identity |
| 9 | Isolation stop, pause and fast monitor. issue-2530-pause-resume | Queue · live stop and execution identity |
| 10 | Gate, cancellation and mandatory blocking lint. issue-4439-task-control and scripts/check-bot-blocking | Queue · live stop and execution identity |
| 11 | Tests in rows 1–10 | Queue · live stop and execution identity |
| 12 | open-for-issue, records and commands. issue-4439-discovery | Hosting · same-head PR discovery under real credentials |
| 13 | issue-branch and solve/auto-continue. solve-auto-continue-detection-1895 | Hosting · same-head PR discovery under real credentials |
| 14 | open-for-issue and creation guard. solve-auto-continue-detection-1895, issue-4439-discovery | Hosting · same-head PR discovery under real credentials |
| 15 | solve/auto-continue. solve-auto-continue-active-pr-4071 | Hosting · same-head PR discovery under real credentials |
| 16 | Auto-continue and issue discovery. solve-auto-continue-detection-1895 | Hosting · same-head PR discovery under real credentials |
| 17 | Tests in rows 12–16 | Hosting · same-head PR discovery under real credentials |
| 18 | codex-state/limit-recovery. issue-4439-codex-recovery | Auth · real login, storage and quota transitions |
| 19 | Shared wait verification. issue-4439-codex-recovery | Auth · real login, storage and quota transitions |
| 20 | Persistent wait records. issue-4439-codex-recovery | Auth · real login, storage and quota transitions |
| 21 | codex-state/daemon. issue-4439-codex-recovery | Auth · real login, storage and quota transitions |
| 22 | codex-state/shared and operator. issue-4439-codex-recovery | Auth · real login, storage and quota transitions |
| 23 | Daemon revocation diagnosis. issue-4439-codex-recovery | Auth · real login, storage and quota transitions |
| 24 | Tests in rows 18–23 | Auth · real login, storage and quota transitions |
| 25 | recovery/run-changes. issue-4439-run-evidence | Recovery · parent and child worker receipts |
| 26 | comments/session-changes. session-changes-3211 | Recovery · parent and child worker receipts |
| 27 | Session verdict and Telegram queue. session-no-changes-outcome-3215, solve-no-changes-exit-code-3215 | Recovery · parent and child worker receipts |
| 28 | Tests in rows 25–27 | Recovery · parent and child worker receipts |
| 29 | live-pr-link, telegram-ui-messages. issue-4439-telegram-links | Telegram · actual link, message revision and image retrieval |
| 30 | issue-4439-telegram-links, issue-4452-links | Telegram · actual link, message revision and image retrieval |
| 31 | prompt-text and pr-image-link-repair. test-fork-screenshot-url-1561, test-pr-image-link-repair-2239 | Telegram · actual link, message revision and image retrieval |
