# December 30 carry-forward checks

[Issue 4461](https://github.com/link-assistant/hive-mind/issues/4461) and [PR 4462](https://github.com/link-assistant/hive-mind/pull/4462) include ten earlier merges. The baseline for retained behavior is 0076dd113. The following results distinguish controlled regressions from unresolved deployment evidence. Paths below omit the tests directory and .test.mjs suffix unless specified.

## Reviews of PR 4453

Replayed all issue-4452 suites and antigravity-4278 on 7318b1a61 with required clink. All 273 checks passed without skips. Numbers refer to the [first review](https://github.com/link-assistant/hive-mind/pull/4453#issuecomment-8150592782) and [second review](https://github.com/link-assistant/hive-mind/pull/4453#issuecomment-8163030549). See the [original timelines and reproductions](../../../../../../docs/case-studies/issue-4452/verification.md).

| Review and issue | Implementation and regression | Evidence still needed |
| --- | --- | --- |
| First 1 and 5, second 4 · #4450 | issue-4452-ci and issue-4452-review check external status, evaluated revision, missing workflow state, pages, other branches and denied vs empty history. test-fix-ci-cd.mjs checks the issue contents. 745b4b462 intentionally supersedes the earlier free-text hold. Real dependencies still block. | Live host permissions, Codacy result and follow-up on the evaluated head |
| First 2, second 5 · #4153 | issue-4452-links and issue-4452-review check typed identity, cross-repository ambiguity and missing pagination evidence. See [body rewrite and watch receipts](issue-713.md). | Actual repair and deletion events on each provider |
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

The host and tool matrix in issue-4452-capabilities exercises simulated adapters. The tests do not grant repository mutation rights, real account entitlements or access to private history. No live fixture creation or shared label changes were needed. Related upstream work is tracked in [Anygram 3](https://github.com/link-foundation/anygram/issues/3).

## Additional merges

On 918603493 the following command passed 128 checks without skips in an isolated home.

```bash
node --test --test-concurrency=1 tests/{telegram-command-routing-4101,telegram-peer-discovery-4101,docker-disk-space-diagnostics-3469,resource-scope-4313,fix-dependabot-ci-4457,fix-all-4458,issue-4461-fix-checkpoint,resume-workspace-4293,hive-manager-launch-4433,issue-4441-preview,issue-4446-recheck,adapter-4446,issue-4461-actions,issue-4461-gate,issue-4461-notices,issue-4461-terminal}.test.mjs tests/test-fix-ci-cd.mjs
```

- #4460 and #4458. [Maintenance replay at 805e90e5a](../../../4458/pulls/4462/README.md) covers interrupted phases, opt-in repeat and two concurrent errors.
- #4459 and #4457, #4280 and #4278. See second review 6 and 7 above.
- #4296 and #4293. resume-workspace-4293 covers checkout identity. c480919dd preserves ambiguous recovery branches beyond the history search. Earlier unrecoverable workspaces remain unknown.
- #4447 and #4446. 892f3eb14 isolates manual refresh from the quota watcher. issue-4446-recheck and adapter-4446 use synthetic credentials. The original suppressed Python exception and missing containers cannot be reconstructed. A genuine reset, entitlement and chat receipt require provider access.
- #4443 and #4441. 9712bee12 and issue-4441-preview exercise paginated cleanup. The read-only preview retained 1,386 refs. No protection or branch was changed.
- #4440 and #4439. [Task controls 1–31](task-control.md) distinguish provider and fixture evidence.
- #4438, #4432 and #4437. f7862deb1 and 9878fb86c cover merge and native upgrade. See [schema evidence](verification.md) for collision, WAL and contention checks. Live production restoration remains unverified.
- #4436 and #4433. 96b1b1ed4 and hive-manager-launch-4433 exercise identity across attempts and launch outcomes. 14972cf2f separates restart evidence from a stale OOM record. A historical exit 137 alone leaves the victim unknown.
