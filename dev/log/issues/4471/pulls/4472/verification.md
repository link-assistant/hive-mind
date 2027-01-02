# Verification for [issue 4471](https://github.com/link-assistant/hive-mind/issues/4471) and [PR 4472](https://github.com/link-assistant/hive-mind/pull/4472)

## Release boundary

The [main release log](https://github.com/link-assistant/hive-mind/actions/runs/53211059107/job/164790702451) declares write access to contents at lines 22–23. The resolver selected the default installation credential at line 4269. A missing release led to the repository guard before a create request. The failed check did not log the response. Neither an absent field nor an actual denial can be established retrospectively. The separate Docker cancellation probes received 401 and started no uploads.

| Scope | Evidence on January 2 UTC | Result and owner |
| --- | --- | --- |
| Main | 1ffb1cf025bf1dbdf57f850eaf73937835328795, [pipeline](https://github.com/link-assistant/hive-mind/actions/runs/53211059107) | Failed at release. Maintainer must verify the next main run and its exact SHA independently. |
| Published | [npm 2.67.0](https://www.npmjs.com/package/@link-assistant/hive-mind/v/2.67.0), gitHead 2d8499940bd2ad0c64cee934f79ffe0fbd0c54c5 | Streamed tarball matched npm SHA-512. Verified name, version and changelog from the version commit. Never republish it. |
| Missing or unknown | GitHub release and tag and gh-pages package returned 404. Latest GitHub release was v2.66.0. Both Docker Hub version tag lookups returned tag not found. | No proof about untagged uploads or private Sentry bundles. Registry owner must verify push and cancellation for both repositories and reconcile old sessions before recovery. |
| Candidate | 3363d5899, d1a3bb9ce, ba4f6cdf4 on Linux with Node 26.15.1 | issue-4471-release, issue-4471-recovery, issue-4461-release-evidence, helm-release-2082 and sentry-release-4238 exercise denial, missing permissions, repository identity, wrong tag, missing and existing artifacts and interrupted writes. Read-only Git advertisement succeeded with a user credential. Installation responses and remote faults are fixtures. |
| Deployment | [Operator observations](https://github.com/link-assistant/hive-mind/pull/4472#issuecomment-8296124329) on 2.63.3, including the local patch | No production changes here. Deployment owner must verify the released binaries, image contents and live chat receipts independently. |

After merge use **Recover 2.67.0** on main with the existing release credentials. The registry input records the owner's verification. Leave it false if unresolved. GitHub and Sentry can reconcile independently of registry permission. Docker remains visibly blocked and Helm waits for both manifests. Never retry npm publication. Compare the Git tag SHA and generated changelog with the pinned commit. Check each Linux amd64 and arm64 config and digest, both version indexes, Helm chart archive, index digest and release asset, Sentry source and test file lists and last commit. Run again and verify the same identities with no new uploads. Do not overwrite conflicting versions or move latest. Only the release owner can supply these live readbacks and the subsequent main result.

## Settlement and admission

The January 1 Box and Local Mind exits and January 2 gh-manager and Sensitive Data Sanitizer delays occurred on the old deployment. In particular, 24m08s from gh-manager exit to notification includes waiting and database maintenance. The private replay reported by the operator improved from 448.223 seconds to 535 milliseconds with the inherited typed mapping table. The 428.68 and 0.728 second live phases involved different tasks. None of these are Telegram transport latencies.

Controlled Linux run with the history code from 79bf2c6b9, one 1,084,731,392 byte history, two simultaneous WAL forks with 105,718 facts each, 10,510,336 metadata bytes each and a late writer. Run on disposable storage with over 24 GiB free.

```sh
(ulimit -d 524288 && node --max-old-space-size=96 experiments/issue-4471-history.mjs --large)
```

| Pass | Queue ms | Lock held ms | History ms | Metadata ms | Removal ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| First | 6 | 93306 | 69126 | 556 | retained |
| Second | 93315 | 99453 | 77183 | 827 | retained |
| Late metadata writes | 6 each | 35346 and 35245 | unchanged | committed | retained |
| Last verification | 40 and 6 | 26109 and 20056 | unchanged | unchanged | 17 and 40 |

First history snapshot took 2692 ms, comparison 1750, integrity checks 9086, 8550 and 12012, DELETE 1384, UPDATE 1144, INSERT 1199, quick check 27393, checkpoint 1072 and COMMIT 3. Four plans used indexed baseline lookups. The fixture rejects a correlated baseline scan and checks 211,437 facts including the late write. Peak controller RSS reached 71,164 KiB and worker RSS 97,760 KiB. The longest timer gap was 72 ms. Enable HIVE_MIND_CODEX_SQLITE_DEBUG=1 for bounded phase timings. Unchanged generations skip the worker. A changed shared host generation still incurs verification costs even when no rows change.

| Requirement | Controlled evidence and revision | Remaining evidence and owner |
| --- | --- | --- |
| WAL, ID remaps, repeated cleanup, interrupted writes, schema and row identity | a765d6fad and 79bf2c6b9, issue-4471-history, issue-4356-codex-sqlite and issue-4468-settlement. Include retained replay, late writes, orphan and quarantine cases. | Storage owner needs original forks for exact incident comparisons and both deployed backends for long-run disk and descriptor measurements. |
| Fresh private storage and rollback | 79bf2c6b9 and a47b35109, issue-4471-private. Two owner partitions, WAL inserts, independent artifacts, checksums, changed owner, symlink, retained restart and native and routed mounts. Empty work and baseline save both full copies, over 2.16 GB for the synthetic history alone. | Docker CI runs experiments/issue-4471-docker.mjs. Operator must confirm a fresh stock Codex task and authorized resume against actual bind mounts. Existing containers retain their old mounts. |
| Pending settlement, fairness, six consumers, original card and status | af101ec16 and a47b35109, issue-4471-dispatch. Recheck ownership, finalizing and removal markers. Missing receipt stays unknown. Original exit edit precedes final success. A 300000 ms test interval starts at confirmation. | Operator must confirm Telegram edits through removal on both image types, including manager cancellation and uncertain launcher receipts. |
| Physical capacity, eight paused workers and two completed records | 654c661e2 and 2be19e45a, issue-4471-private, issue-4471-dispatch and issue-4468-pressure. The 1 MiB versus 4096-byte case removes the 256-fold overstatement. At 4.94 GiB none qualifies. At 18.95 GiB a supervised candidate can fit while fresh starts stay blocked. | Operator recorded eight original IDs and edits preserved through 09:28 UTC, then 23.76 GiB free. These observations apply to the workaround only. Desktop, Linux daemon, VM, quota, sparse and remote pools need simultaneous readings and measured relief. |

## January audit and inherited scope

The January 2 window covers 20 launches on 2.63.3. Fifteen exited zero, one exited one and four were still running at cutoff. Counts of failed tools, warning lines and embedded fixtures do not alter that denominator. All candidate checks below are Linux fixtures unless stated otherwise.

| Requirement | Reproduction or control | Evidence still needed |
| --- | --- | --- |
| gh-manager #104 | 1f7ae1dbb and b04fceb5d, issue-4471-audit. Full body at 7819ff9309a9dfdb9bad05c92a403f160c066620 produces zero blockers. Adding a standalone dependency produces one. Preserve wrapper exit 1, work evidence, verification uncertainty, links and next action. | Image owner to confirm both image builds and GitHub and Telegram rendering. No changes to that PR. |
| Missing log, startup, genuine disappearance and interrupted clones | Same revisions, issue-4471-audit and issue-4461-checkout. Distinguish missing evidence from an observed running task that disappeared. Verify partial work before reuse. Record attempt, pack growth, transfer time and deadline. | Operator needs original launch and footer receipts, promisor object state and pause intervals for the named clones. A frozen process alone cannot establish how long its network peer waited. |
| Delivery and discovery | b04fceb5d and af101ec16, issue-4452-events, issue-4471-dispatch and issue-4468-audit. Unchanged 400 is a confirmed edit. Eleven repeated rate-limit samples count once. Exercise retries on one existing message, permission denial plus zero checks, changed PR head and lost sweep cursor. | Chat owner to match getChatMemberCount, two peer sends, command IDs and reply receipts. A discovery failure does not prove a missed reply. Individual Net Probe polls and Universal Translator child checks require revision-specific logs. |
| Stock tools and configuration | b04fceb5d, issue-4461-preflight and issue-4468-audit. Reject empty, malformed or redirected inputs before handover. MCP exit 124 is inconclusive. Missing hooks, pricing fallback, tool denials, retries and analytics loss do not prove task failure. | Provider owners to verify catalogue availability, pricing, supported flags, worker counts, approvals, transcript continuity and billing independently. Compare original Box and Voice large diffs with authorized fallback artifacts. |
| Memory | issue-4468-terminal and issue-4468-review on the candidate. Surviving and fatal controls remain separate. Voice #235 had seven OOM events, one kill and a successful task. | Victim unknown without process evidence. Operator to compare configured limits with cgroup records, actual workers and task exit after release. |
| Upgrade and recovery | e77820aea1fd382d4010a8e39187dda1e7440ffb to ba4f6cdf4 with experiments/issue-4468/upgrade.mjs and a disposable legacy store. Snapshot and events survived isolated rollback. One dispatch despite a lost reply. issue-4468-upgrade, reload, manager and pressure exercise stale identity, retained work, queues and pauses. | No live container or account used. Deployment owner must verify actual upgrade, rollback, dirty worktrees, credentials, original chats and exactly one controller for all states. |

The [112-file comparison](../../../4468/pulls/4469/release-cases.tsv) retains the previous release, overlay and candidate outcome and behavioral disposition for each of its 1,070 cases. The 80 failing overlay cases include renamed synchronous exports, stronger identity and delivery checks and changed diagnostic surfaces. Preserve the current counterparts and the single-card behavior. The [original replay](../../../4468/pulls/4469/verification.md#release-comparison) is historical evidence, not a rerun of every row here.

Carry forward each requirement, test and gap in the [December audits and 190 records](../../../4466/pulls/4467/coverage.md#original-reports-and-follow-ups), [27 linked decisions](../../../4466/pulls/4467/coverage.md#linked-decisions), [ten merges and twenty sources](../../../4461/pulls/4462/carry-forward.md), [31 controls](../../../4461/pulls/4462/task-control.md), [provider operations](../../../4461/pulls/4462/hosting.md) and [January 1 ledger](../../../4468/pulls/4469/verification.md). Only the named observations above amend those rows. Unavailable private evidence remains unknown, including the original 13 forks and 52 MB log. Thirteen disposable histories test batching. They do not identify the original owners.

Failure and network inventories track reviewed code locations and tests. They do not prove exhaustive fault injection. For each unverified operation the integration owner still needs pre-accept and post-accept timeout, reset, throttling, expired credential, denial, truncation and process-restart evidence. Check remote identity and effect before retrying. GitHub, GitLab, Bitbucket, Telegram and agent owners must supply authorized fixtures and provider receipts. Billing, TTY, cancellation, launch identity and protected branch cleanup remain independent owner checks. Do not change protections or publish private records.

## Operator sequence

1. Keep the existing controller, versioned state, task homes and credentials intact. Follow [host configuration and TLS probes](../../../../../../docs/HOST-PRESSURE.md) for the actual daemon and bind devices. Compare available bytes with the host. Set HIVE_MIND_MIN_START_INTERVAL_MS=300000 to reproduce the operator's five-minute policy. Otherwise retain the configured interval.
2. Run the candidate audit before stopping the old owner. From the candidate root run `node src/lib/agents/config/startup.mjs --preflight src/lib/agents/config/audit.mjs`. Preserve a verified empty optional regular file under a private backup name before retrying. Stop on links, unexpected owners, malformed nonempty files or another audit failure. Do not loop restarts.
3. Compare original execution IDs, container IDs, working trees, queue entries and chat, topic and message IDs. Fresh Telegram Docker Codex attempts use changes mode. Keep each old mount through settlement. Do not share or replay the private archive into a different task. On rollback drain new work and preserve archive and receipts separately. Restore the previous controller and its matching state copy with only one owner active.
4. Inspect `hive-manager pressure status` and `hive-manager sqlite-reconcile --dry-run`. Check pending writers, retained ownership, quarantine and retries. Only a revalidated stopped and removed attempt can be retired with `hive-manager sqlite-reconcile --apply SESSION`. Interrupted fork staging remains with its owner until safe settlement. Do not delete unknown copies or vacuum under pressure.
5. Pausing does not free allocated bytes. Leave automatic recovery on its normal reserve. If all are frozen and a supervised attempt is offered, verify physical headroom independently, then use `hive-manager tasks unpause EXECUTION --supervised` for that one generation. Confirm activity and a new capacity sample before any next action. If no attempt fits, restore physical capacity while preserving every workspace.

After a verified release provides both host metrics and pressure control, the control-center maintainer should change only the existing hive-control-center deployment script to start the supported hive-manager service and probe it from the root container. Keep the implementation here. Deployed checks are independent of source review.

## Candidate replay

On 1e359bcfd111fa31ba479b019e27068599f528ae, Linux Node 26.15.1 passed 211 tests with zero skips in 16.706 seconds. The four focused dependency and photo checks passed after refreshing PNG and sanitizer packages. The bot blocking check covered 594 reachable modules.

```sh
node --test --test-concurrency=1 tests/issue-{4471-*,4468-*,4356-codex-sqlite,4461-preflight,4461-checkout,4452-events,4452-inventory,4461-inventory}.test.mjs
```

The same command at e41b9267075ccb002ea2eac23d06c9bfc4b38475 passed 215 tests with zero skips in 16.903 seconds. Additional Linux checks included the following.

- 617f71912 and ad3bd605d checked live advisory locks and queued tickets without creating probe files. Missing or altered private archives cannot be confirmed by a stale receipt. Duplicate launches preserve existing work.
- 924ae8327 exercised an hour of measured cgroup freeze, absent counters and hard deadlines. The controller uses the cumulative frozen time only where a task cgroup can be identified. No deduction is possible from unavailable counters. A hard wall deadline still applies.
- 1e99e3eb5 ran `node experiments/issue-4471-upgrade.mjs LEGACY RELEASED` with disposable source trees at e77820aea1fd382d4010a8e39187dda1e7440ffb and 2d8499940bd2ad0c64cee934f79ffe0fbd0c54c5 and shared candidate dependencies. Published and candidate transitions and both isolated rollbacks preserved all five states, original message IDs, synthetic credentials and staged and unstaged edits. The controller lock rejected a second owner. This exercises local stores without starting live containers.
- b4adbe429 fixed two reproduced dispatch defects. The fallback screen launcher previously bypassed the settlement hold. A verified deliberately kept Docker fork incorrectly restored the hold after cleanup. Both regression tests failed before the change. The retained receipt still supports settlement after eventual removal.

### Repeated settlement and remote mutation failures

At 7ce8c2f45a39074c37ada0b0da64b9de2d2272e2 the candidate replay above passed 222 tests. The following overlapping hosting, intake and transport set passed 228 tests. Both ran on Linux with Node 26.15.1, with no skips.

```sh
node --test --test-concurrency=1 tests/{issue-4471-hosting.test,issue-4461-{task,hosting,upload}-receipts.test,issue-4452-{adapters,network}.test,git-hosting-{router,forks,pipelines,review-state}.test,test-git-hosting-{workflows,providers}}.mjs tests/issue-{4461-ready,4439-discovery,4452-ci}.test.mjs
(ulimit -d 524288 && node --max-old-space-size=96 experiments/issue-4471-lifecycle.mjs)
```

- Before c84a2048f all three providers accepted an ID alone for issue creation. Check native issue and PR receipts against the expected repository and number. GitLab forks submit to the source endpoint and verify against the destination. Prior organizer, ready and assignee tests now return native provider identities.
- issue-4471-hosting exercised eight mutations per provider across GitHub, GitLab and Bitbucket. Each issue, PR, issue comment and PR comment create and edit received timeout before acceptance, timeout after acceptance, reset, truncation, HTTP 401, 403 and 429. The 168 simulated failures each made one mutation request. issue-4452-adapters also demonstrated journal recovery across reopened stores, a delayed issue listing, throttling and a truncated creation response. This does not prove live effects or cover every operation in the full inventory.
- At b16097146 four bounded batches each contained one normal settlement, retained replay with late WAL writes, wrong owner, cancelled admission and interrupted final writer verification. Recovery preserved the expected rows and integrity checks. The 5, 10, 15 and 20 archived attempts occupied 475136, 925696, 1376256 and 1826816 allocated bytes including control data. Descriptors stayed at 19 and controller RSS rose from 72024064 to 78962688 bytes. No fork directories remained between batches. This measured a short local run. Longer observations on both production backends are still needed.

## January 2 follow-up through 10:38 UTC

These Linux checks used Node 26.15.1 and disposable files. Docker state, launcher, agent output and Telegram acknowledgements were fixtures. The deployment owner still needs matching original receipts on a released build. No private content is included.

| Requirement | Regression and candidate evidence | Operator readback |
| --- | --- | --- |
| Meta Language routing | b8338057e, issue-4452-membership. Two aborted attempts at each of getChatAdministrators and getChatMemberCount, controller restart, then success. Count two recovered attempts for each operation under the original receipt lease. One accepted task. | Match recovered calls to actual command, reply and processing IDs separately. |
| Box completion | ec0434067, issue-4471-dispatch. The original card previously reached delivery before a late file existed in the archive. Block admission during removal, seal the new output, verify the archive, then deliver. A lost reply retries delivery without another removal. | Compare both passes and the final edit on the same message. The reported 10:33:30.525 edit preceded the 10:35:02.330 metadata finish on the workaround. |
| Translator restart and work | bef82481d and 5c902ec09, issue-4471-dispatch and issue-4452-worker. Manager and Telegram formerly reached launch during finalization. Rotate the host writer identity under the lock before restart. Force a new merge for unchanged bytes. A real Git index, three modified files and one untracked file survive recovery. Launcher acceptance, Git sampling and thread creation alone leave the card recovering. A typed command start changes it to running. | Verify preserved work, actual agent activity, same topic and message, Docker generation and accounting separately. Docker OOMKilled and exit 137 are confirmed in the report. The victim remains unknown. |
| Manual retirement | ad174c9c3, issue-4471-dispatch. A stale selection with the same inode could retire a later generation. Check identity at selection and under the history lock, refuse a direct managed merge and allow verified manager reconciliation. | Match dry-run selection, stopped writer, container removal and archive receipt. Retain ambiguous work. |

The following set passed 339 tests without skips on the code and inventories at 9f6f9ed16.

```sh
node --test --test-concurrency=1 tests/issue-{4471-*,4468-*,4356-codex-sqlite,4461-preflight,4461-checkout,4452-events,4452-inventory,4461-inventory}.test.mjs tests/issue-4452-{membership,worker,network,adapters,capabilities}.test.mjs tests/{session-launch-observation-3209,issue-4461-concurrent}.test.mjs
```

### Compatibility replay

The [112-file selection](../../../../../../experiments/issue-4468/release-files.txt) produced 1,067 passing cases with no skips. The first run at 148c25ebc used the inherited offline replay driver, candidate dependencies and a sparse disposable checkout. Reran affected files through 14755399e after restoring fixture data, locale files, scripts, ESLint rules and the tracked shell and workflow index. Ran the Router 503 case alone with loopback enabled. The slow Docker launch test now creates its real private fork and verifies the merge edit before the single failure notice. Its fake launcher previously supplied no history for the monitor to verify.

Merged reruns by replacing whole files, except the isolated Router case. Compared the multiset of source and test name against the candidate column of [release-cases.tsv](../../../4468/pulls/4469/release-cases.tsv). All 1,067 matched. Of the 80 historical overlay failures, 77 named cases passed directly. The obsolete synchronous import is covered by the 18 registered cases, consecutive OOM recovery by separate shared and legacy UUID cases, and exit 5 by the successful no-change case requiring preservation before removal. The historical release and overlay results retain their original revisions. This exercise does not certify live account access, controller handover or production Docker state.

## January 2 follow-up through 11:18 UTC

- Translator. Before ff4d82e47 the feedback check suppressed matching edits as a fresh clone. The reused worktree test now sees all four paths. Before 914571200 the overlapping parent and successor counted twice. Both record orders now yield one busy recovery until worker evidence arrives. Separate container IDs or execution UUIDs remain separate. Control and persistence retain both records during handoff.
- Net Probe. The detached launcher printed investigation and immediate removal advice even for a successful managed task. At 70341b40b the pinned 1.3.0 package passed two patch applications and the watcher and terminal evidence probes. The managed message is provisional during settlement. Standalone instructions, raw exit evidence and the final controller policy remain intact. The watcher fixture now includes 1.3.0 among versions with native watcher ownership.
- Private task 62aeb6b4. The [operator report](https://github.com/link-assistant/hive-mind/pull/4472#issuecomment-8296124329) covers startup on 2.63.3. At 14a042ba0 two independent owners each wrote a transaction present only in the WAL after the retained pass. Final import preserved both rows and passed integrity checks. The test compared late active and archived rollouts, migrations, locks, generated output, history and index files to the sealed snapshot and rejected changed bytes and an unrelated owner. The production archive is inaccessible here. On the storage host after removal, use `hive-manager sqlite-reconcile --dry-run FULL_SESSION_ID` and check `alreadySettled` against the full original identity. Compare the sealed files and committed rows with the task's own final inventory privately. Do not post transcript or credential data.

At 70341b40b the expanded command above with `tests/test-issue-4143-instance-state.test.mjs tests/test-checkout-normalization-4063.mjs` passed 342 Node tests with no skips on Linux. The launcher checks used the unpacked pinned package, simulated Docker and local dependencies. Run both installed probes in `scripts/test-docker-task-pause.sh` for image parity.

## Hosting mutation follow-up

On Linux with Node 26.15.1 at 70b867217, the hosting, intake and transport command above passed 243 tests. An additional 37 passed with ✔ review new network boundaries, provider imports and missing recovery checks (940.098917ms)
✔ GitHub discovery rejects partial GraphQL inventories, errors and repeated cursors before fallback (1.192334ms)
✔ timeouts are failures and missing baseline evidence never proves an existing failure (0.130917ms)
✔ gitlab merge status probes never merge or mutate the target (1.465584ms)
✔ gitlab comment readback is scoped to one ID and wrong methods cannot create replies (0.31ms)
✔ bitbucket merge status probes never merge or mutate the target (0.214875ms)
✔ bitbucket comment readback is scoped to one ID and wrong methods cannot create replies (0.128917ms)
✔ provider shims keep issue creation and never promote an issue command to a PR mutation (2.143583ms)
✔ push repository is unique, validated before normalization and read from a successful probe (0.7735ms)
✔ GitHub API fallback rejects duplicate IDs, wrong branches and stale runs (0.342ms)
✔ a passed Bitbucket check cannot conceal a contradictory check (0.128ms)
✔ invalid pipeline and job identities prevent log access and retries (0.527375ms)
✔ adapter sanitizes unknown command diagnostics (182.061291ms)
✔ gitlab organizer verifies permission, issue identity and resulting labels (0.480167ms)
✔ bitbucket organizer verifies permission, issue identity and resulting labels (0.084709ms)
✔ a job cannot override its native identity or refer to a different pipeline (0.13575ms)
✔ a successful pipeline row with a partial result never becomes CI evidence (0.299209ms)
✔ changed silent failures need a decision, exact digest and test even when the original catch line is unchanged (3.869459ms)
✔ distinguish rejections, fallback, empty outcomes, detached work and exit without leaking literals (1.11275ms)
✔ fingerprint transitive packages and require upstream ownership for backports (0.347541ms)
✔ deleting the last failure path requires evidence, even when the file survives (0.162167ms)
✔ a reference to an empty or skipped test cannot justify a new silent fallback (1.308458ms)
✔ the base review cannot disappear by restoring a fallback or deleting a post-baseline module (0.19475ms)
✔ every decision references a selected default test or a launcher or stock-package probe in CI (120.465584ms)
✔ the first inventory checks paths already removed from the PR against the Git base (0.773625ms)
✔ the lifecycle gate rejects omitted, skipped, pending and duplicate cases despite unrelated passes (7.29775ms)
✔ an old decision cannot approve a different operation with the same catch (0.357292ms)
✔ no-direct-gh-exec requires a real line comment with a reason local to the operation (75.578666ms)
✔ no-unretried-git-network requires a real line comment with a reason local to the operation (3.672625ms)
✔ require-network-retry requires a real line comment with a reason local to the operation (2.87725ms)
✔ no-slow-await-in-telegram-handler requires a real line comment with a reason local to the operation (5.351334ms)
✔ command diagnostics cannot discard a stream behind a computed conversion or an overridden success flag (2.74575ms)
✔ acceptance ledgers link to existing evidence relative to their own directory (2.047792ms)
✔ a wrapper without error markers still needs review when its operation changes (0.298958ms)
✔ entry helpers preserve literal argv, the default agent and independent placeholder checks (2.210167ms)
✔ workflow and release probe references stay in change detection and failure review (20.986958ms)
✔ operation detail indexes callbacks, returned values and ignored outcomes without source text (1.016708ms)
ℹ tests 37
ℹ suites 0
ℹ pass 37
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1682.503334.

- Reproduce by returning a malformed private token or HTTP error with private status text or CLI stderr. The eight original mutations plus fork, snippet and ready now cover eight faults each, adding malformed JSON to truncation. All 264 REST and 176 CLI cases checked for a single write and private diagnostics. The CLI cases cover gh and glab. Bitbucket uses REST.
- Before a9d81e9f4, alternate URL fields could hide an unrelated repository and unchanged draft receipts could pass. Before 70b867217, returning the wrong label set or Bitbucket author could signal success. The new tests exercise draft and ready, label ownership, lost acknowledgements and a fresh client reading the accepted state before retrying on each host.
- These fixtures use simulated hosts. They establish client behavior for the named operations. They cannot identify the original provider effects, prove durable recovery of every other mutation, or establish the permissions of a live operator account. Those checks remain with each integration owner.
