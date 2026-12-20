# CI investigation for [#4394](https://github.com/link-assistant/hive-mind/issues/4394)

[PR #4397](https://github.com/link-assistant/hive-mind/pull/4397) targets the failures at c454faae4 and includes main through 9394ab9ea. All times below are UTC. The [request](issue.txt) listed ten runs, including an unfinished draft. The [follow-up](issues-4394-comments.txt) named a different draft. Both finished red. The issue had no required sub-issues. The PR had no conversation comments, inline comments or reviews at intake.

## Requirements and decisions

| Request | Action and evidence | Remaining limits |
| --- | --- | --- |
| Check every listed success, failure and warning, including the follow-up | Read the eleven distinct run logs, annotations, artifacts and five more draft runs on the same SHA. Separate test output and opt-outs from jobs that executed. See the timeline below. | An opt-out provides no live E2E result. |
| Fix missed image regressions everywhere | Verify compatible launcher versions against all four image pins, execute the real repair probe in the existing pause test and E2E image, check CLI fallbacks and select mounted inputs. | Docker checks run on main and explicit checks dispatch. The existing PR cost switch remains available. |
| Remove misleading passes and errors | Reject timeouts and crashes in all three Telegram validation suites. Preserve failed draft reasons and cleanup errors without reporting a second exception for a policy decision. | GitHub policy and external solver failures still require action outside this checkout. |
| Compare the complete trees in language priority order, reuse CI practices, report shared defects | [Inventories](templates), mapping below and [C++ report](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/issues/70). | No equivalent launcher, draft planner or fixture deletion logic in those templates. |
| Follow the repository guide and keep all changes in one PR | Retain checks on the merge result, release safeguards, full source suite and trusted event policy. Use a patch changeset. Add regression tests and replay evidence to this branch. | No direct release, deletion or ruleset change. |

## Sequence and diagnosis

Run numbers identify the matching files under [ci-logs](ci-logs). Line numbers refer to decompressed logs. Metadata records the SHA, job IDs, step conclusions and times. [Annotations](annotations.tsv) are keyed by job. [Artifact IDs](artifacts.tsv) map to the original archives under [artifacts](artifacts). The Actions logs retain GitHub masking. A Telegram token-shaped fixture was additionally redacted before archiving.

- **November 9, 16:40 and December 18, 14:33.** Pip graph 42657181071 line 68 and Docker update 50316610007 line 69 both print a certificate rehash warning before dependency resolution. The system trust bundle contains multiple certificates. The updater successfully installs individual certificates. Pip lines 117–121 explicitly skip an empty manifest set after c81723999 renamed a copied case-study manifest to a snapshot. The Docker group had nothing to update. Neither event justifies adding a fake manifest or disabling TLS. The [existing Dependabot report](https://github.com/dependabot/dependabot-core/issues/16738#issuecomment-7461701337) reproduces the same graph run and Docker equivalent with OpenSSL. The shared updater can rehash a directory of individual certificates.
- **December 19, 09:39.** Cleanup 50471868398 lines 314–326 correctly refused to delete 1,112 stale E2E branches and 272 related PR heads. [Rule 21204104](rule.json) forbids deletion on every branch, with no exclusion or bypass. The script emitted the actionable error and then threw it again with a stack. Known failures now each emit an escaped annotation and set exit status 1. Unexpected exceptions still propagate. Tests cover permission errors, budget, 503s, refusal, bypass and preview. Dry runs [50562218882](https://github.com/link-assistant/hive-mind/actions/runs/50562218882) and [50562620070](https://github.com/link-assistant/hive-mind/actions/runs/50562620070) independently confirmed the count, the latter at line 316 with the new reporter.
- **Administrative blocker.** A repository administrator must review the [rule](https://github.com/link-assistant/hive-mind/settings/rules/21204104) and authorize deletion narrowly for disposable fixture branches or a dedicated cleanup identity, then rerun the default-branch cleanup. A global exception for issue branches would expose unrelated work. [GitHub's deletion rule](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#restrict-deletions) applies independently of workflow write permission. Keep the explicit failure on main. The PR preview makes no mutations.
- **19:02.** Dependabot Health 50527232998 line 268 found one open update and zero stuck updates. This is a health check, not a freshness test.
- **20:12–21:25.** Commit 6b1699e0e moved start-command to 1.0.3. Hive Manager's exact repair list stopped at 1.0.2. Merge c454faae4 triggered 50539339182. The independently mocked manager test and Dockerfile pin test ran at lines 37151 and 54242. The suite reached 932/932 at 62495. Neither connected the installed binary to recorded-resume repair. The real probe at line 123 in start-command-list.mjs hit the guard in DinD at 65678–65687 and standard at 68450–68458. Both exited 1 at 65741 and 68512. Pipeline Status at 68915 correctly blocked release. Freshness exceptions for native CLI recipes and Router are tracked in #4027 and #3395. They do not explain this failure.
- **Same suite, line 59979.** A test printed a full credential-shaped fixture. The three dry-run harnesses accepted a null exit after a success banner and treated any crash as expected invalid input. The shared checker now requires a normal exit, the corresponding validation message and no contradictory result. The command no longer prints raw arguments. The fixture retains the token shape with synthetic characters. The mock covers a killed child, a missing module, incorrect status and both invalid override forms.
- **Other checks on c454faae4.** Links 50539339141 reported 2,400 links, 13 excluded and zero errors. Security 50539339147 passed dependency audit and both CodeQL analyses. The two SARIF files contain zero results. Workflows 50539339146 passed its selected gates. Its ShellCheck selection omitted active probes inside experiments. E2E 50541626969 line 38 explicitly recorded the disabled automatic real GitHub matrix. The success covers that notice only. Running the live matrix would create fixtures under a known deletion ban.
- **23:03–00:36.** Seven Formal AI attempts on c454faae4 failed. See the replay table below. Issue #4394 was opened at 00:05:54 on December 20. The comment at 00:37:02 followed completion of the second named draft.
- **December 20, PR verification.** The first PR run 50561453723 lines 4287–4294 also identified stale Qwen Code 0.30.6 and OpenCode 2.6.4 in three images. We updated to 0.30.8 and 2.6.5. Main incorporated the same pins and start-command 1.0.4 via #4396 during this investigation. Merging 9394ab9ea retained those values. The standalone runtime verifier still defaulted to OpenCode 2.6.3 and Qwen 0.30.6. The new fallback assertion caught this discrepancy. Run 50561830746 was superseded by a push while its source suite was running (line 50592). GitHub provided no log for unstarted cancelled jobs. Check the latest PR SHA for the final verdict.

## Reproducing and preventing the image failure

In an isolated checkout of c454faae4 with Bun 1.5.0 and Node 26.15.1, repeat with each release. The fixture uses a temporary store and a simulated Docker response.

```sh
for version in 1.0.3 1.0.4; do
  prefix=$(mktemp -d)
  npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund "start-command@$version"
  bun experiments/issue-4271/start-command-list.mjs "$prefix/node_modules/start-command" "$PWD/src/hive-manager/task/repair-records.mjs"
done
```

[Before](reproductions/repro-1.0.3.txt), listing and detached execution checks passed before repair exited 1. Upgrading alone [also failed](reproductions/repro-1.0.4.txt). Both releases now pass ([1.0.3](reproductions/after-1.0.3.txt), [1.0.4](reproductions/after-1.0.4.txt)), including [without project dependencies](reproductions/no-deps.txt). Retaining an explicit list protects the record store from untested future formats. A rollback to 1.0.2 would lose the upstream launcher fix tracked in [start #296](https://github.com/link-foundation/start/issues/296).

The new assertion runs during dependency detection even on Dockerfile-only changes. The stock and DinD builds, Coolify and the E2E candidate now exercise the same repair path. The source pause check runs it with the installed package before image publishing. Detector tests exercise actual Git diffs for both additional Dockerfiles and mounted probes, including a workflow-only fixture. [Before](reproductions/detect-before.txt) the E2E Dockerfile selected no image checks. [After](reproductions/detect-after.txt) the gate is selected. The specialized E2E and Formal AI images still build in their respective workflows.

## Draft evidence and upstream action

| Run and issue | Observation in the run log | Result |
| --- | --- | --- |
| 50551424826 / #4382 and 50552971932 / #4389 | EvidenceCollected, lines 6767 and 6695 | Original evidence-only state preserved |
| 50551429652 / #4384 | EvidenceCollected, lines 5718–5719, diff unavailable | Missing state recovered |
| 50551426780 / #4383 | ExternalEvidenceUnavailable, failed GraphQL fetch, line 5119 | Missing state recovered |
| 50552969178 / #4388 | Completion POST followed by Body already used at 3711–3715, exit 1 at 3936–3937 | Tool failure preserved |
| 50556492346 / #4392 | UnresolvedReferences at 7987 for a Telegraf stack path, exit 5 at 8753–8754 | Missing state recovered |
| 50557367760 / #4394 | IncompleteSourceObservation at 11281 after reading only cleanup-test-repos.yml, exit 5 at 12043–12044 | Missing state recovered |

The 0.359.9 wrapper reported stops as assistant text. The consumer recognized one form only after observing an empty or diagnostic-only diff. A changed PR file count can also leave the diff unverified. We cannot infer the exact reason for the missing count from these logs. A matching issue URL and known stop sentence now supply diagnostics after independent no-change evidence. A measured implementation takes precedence. An unavailable diff remains unknown. The receipt writer records the same state on newer solvers. Enable `HIVE_MIND_CI_VERBOSE=true` to see counts, stable head/base checks and receipt flags. Cleanup provides `CLEANUP_VERBOSE=true`. Both default off.

[Replay](reproductions/draft-replay.txt) used readDraftSessionLog on each extracted archive and makeDraftOutcome with the archived task target, process, change, session and log. Four additional stop reasons survived. All seven failures remained rejected under the [draft contract](../../../../../../docs/FORMAL-AI-DRAFTS.md). A prose stop cannot establish implementation. [Formal AI #1716](https://github.com/link-assistant/formal-ai/issues/1716#issuecomment-7877880788) has the reproduction and proposed handling of missing observations. [Agent #354](https://github.com/link-assistant/agent/issues/354) includes a [reproduced retry failure](reproductions/agent.txt) with a consumed POST body. The production stack is missing, so the precise transport path remains unconfirmed. These upstream behaviors are outside Hive Mind. Retrying failed solvers blindly could duplicate PRs and would obscure the missing work.

## Full template comparison

Each .tree file starts with the upstream commit and lists every file with its blob ID. The companion TSV records same-path equality, identical content anywhere, role, line count and signals. Counts include samples, documentation, tests, manifests and auxiliary scripts. The automation column includes .github, scripts, hooks, CMake and Dockerfiles. [Hive inventory](templates/hive.tsv) covers 192 local automation and root files, including all 17 workflows and five local actions. Matching names alone cannot prove equivalent behavior.

| Template | All files | Same path identical / different / absent | Automation | Workflows |
| --- | ---: | ---: | ---: | ---: |
| [JS/TS](templates/js.tsv) | 580 | 3 / 50 / 527 | 107 | 9 |
| [Python](templates/python.tsv) | 355 | 2 / 16 / 337 | 62 | 8 |
| [Rust](templates/rust.tsv) | 385 | 2 / 19 / 364 | 93 | 9 |
| [C++](templates/cpp.tsv) | 556 | 2 / 15 / 539 | 98 | 7 |

To repeat, extract each link-foundation/<language>-ai-driven-development-pipeline-template archive at the recorded commit under the matching short name in a parent folder. From the repository root run the following with that parent as ROOT. The existing comparison utility verifies every blob before indexing its contents. The local snapshot predates the evidence archive.

```sh
sed 's@4350/pulls/4351@4394/pulls/4397@' experiments/issue-4350/compare.py | python3 - "$ROOT" 289d40784
```

### Applying the [CI/CD guide](../../../../../../docs/CI-CD-BEST-PRACTICES.md)

- **1–5, selection, sizing, formatting, analysis and ordering.** JS separates detection from expensive builds and checks standalone scripts. Python and Rust also lint tracked shell files. Hive's detector now includes real execution probes and checks pins early. The existing syntax and size checks cover tracked files and unterminated final lines. Retain the file-size ratchet, Prettier, ESLint, duplication checks and bounded test jobs. The JS example app and cross-language starter jobs have no corresponding product to publish here.
- **6–10, versioning, merge checks, hooks, release and concurrency.** Preserve changesets, merge-tree tests, pre-commit hooks, protected release preflight, serialized main publishing and separate ready-for-review runs. The templates' packaging tools differ by ecosystem. This package publishes via npm, Docker and Helm. Keep Rust native builds and the existing Python/C++ tool checks scoped to actual inputs. Avoid adding unrelated package publishing credentials. Template infrastructure reruns address unacquired jobs. These failures had runner logs and deterministic application or policy evidence.
- **11–13, credential, documentation and architecture checks.** Keep Secretlint and CodeQL, the existing links and documentation checks, native architecture jobs and manifest merge. Removed the test command echo that printed a token. Monitor opt-in real E2E separately from PR tests. Archived case-study snapshots are evidence, not live dependency manifests.
- **14–17, workflow quality, dependency audit, publishing and diagnosis.** [actionlint](https://github.com/rhysd/actionlint) integrates ShellCheck for inline scripts. External scripts require [ShellCheck](https://github.com/koalaman/shellcheck) directly. Extend the existing warning-level job to seven active experimental shell inputs. Avoid running unrelated historical research scripts. [zizmor](https://github.com/zizmorcore/zizmor) continues to inspect Actions security. The C++ release job calls an unchecked budget script. A [reproduction](reproductions/cpp-shellcheck.txt) and workaround went to [template #70](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/issues/70). Keep lockfile audit, preflight, explicit policy errors, failure annotations and status gates. The [inventory regressions](reproductions/recheck.txt) verify that every job feeds its pipeline status gate.

## Focused validation

- Run `node tests/test-issue-2187-current-dependency-pins.mjs`, `node --test tests/hive-manager-library-4116.test.mjs` and the real launcher probe above. Compare [fallback failure](reproductions/pin-runtime-before.txt) with [pass](reproductions/pin-runtime-after.txt).
- Run `node --test tests/issue-3785-image-gate-selection.test.mjs` and `node tests/workflow-shellcheck-4025.test.mjs`. The current probe set passes ShellCheck at warning severity.
- Run `node --test --test-concurrency=1 tests/formal-ai-draft-{outcome-3910,4072}.test.mjs tests/ci-inventory-4350.test.mjs`. The [regression](reproductions/outcome-before.txt) originally lost the planner reason.
- Run `node --test --test-concurrency=1 tests/cleanup-task-fixtures-{budget-4025,ruleset-2625}.test.mjs tests/telegram-dry-run-4394.test.mjs`. Compare [missing API error annotations](reproductions/cleanup-before.txt) with [cleanup results](reproductions/cleanup-after.txt). The full suite exercises the actual Telegram child processes.

## Verification on the branch

[Checks-only run 50561826283](https://github.com/link-assistant/hive-mind/actions/runs/50561826283) passed. The log shows an eligible detached resume in Coolify at line 55953, the execution smoke test at 59093, DinD at 92674 and standard at 96206. The two runtime inspections also passed. Run 50562622282 was superseded by the next push during test setup (lines 43175 and 45652). Both [push checks](https://github.com/link-assistant/hive-mind/actions/runs/50563187737) and [ready checks](https://github.com/link-assistant/hive-mind/actions/runs/50563189069) succeeded on 1d6ec8a68. The latter source job exercised all three Telegram suites, including the three expected invalid override exits.

The selected-file count of 934 in that run included the imported dry-run helper as a standalone file. Comparing `node scripts/run-tests.mjs --list` before and after the repository's helper marker removed only tests/helpers/telegram-dry-run.mjs. The 933 remaining entries include the mock regression and all three real CLI suites.

[Run 50565305451](https://github.com/link-assistant/hive-mind/actions/runs/50565305451) confirmed 933 passing files at line 71021. Its final freshness check at 01:51:32 (lines 71919–71924) caught [Agent 0.30.0](https://github.com/link-assistant/agent/releases/tag/js-v0.30.0) published at 01:49:40, during the suite. This release incorporates the [upstream fix for #354](https://github.com/link-assistant/agent/commit/862b0d008f366fb1ece585193b03fe89b0f17b4b), including opt-in dispatch metadata. Repeating the same buffered POST and mock socket error with the tagged implementation on Bun 1.5.0 now reads the correct bytes twice and [returns 200](reproductions/agent-0.30.0.txt). All four images and the runtime fallback now select that release. The original transport stack remains unavailable.
