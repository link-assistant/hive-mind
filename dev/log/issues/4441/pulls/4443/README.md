# CI investigation for [issue 4441](https://github.com/link-assistant/hive-mind/issues/4441) and [PR 4443](https://github.com/link-assistant/hive-mind/pull/4443)

The release stopped because both Docker builds loaded Hive Manager from a checkout without its dependencies. The other two red runs accurately reported an incomplete cleanup and a rejected draft. Of the seven successful runs, the link checker restored an expired cache, two managed updaters warned while indexing certificates, and one matrix explicitly reported that real E2E was disabled.

## Evidence and sequence

The input is in `issue.txt`. The issue comments, sub-issues, PR conversation, inline comments and reviews were empty at collection. `pr.txt` shows the initial placeholder. The ten cited runs, the draft for this issue and the initial two PR checks appear in `runs.tsv`. Times below are UTC in 2026. Each ID maps to metadata and a complete compressed CLI log in `ci-logs/`. For example, use `gzip -cd ci-logs/51796162624.log.gz | sed -n '67022,67033p'`. Logs retain GitHub's masking. Temporary signed asset queries and URL credentials are redacted. See `artifacts/inventory.tsv` for the downloaded reports, both solver sessions and both CodeQL outputs. Compare job conclusions with `main-checks.tsv`, `main-jobs.tsv` and `annotations.tsv` before treating a log match as an error.

| Time | Run or commit | Observation and disposition |
| --- | --- | --- |
| Nov 9 16:40 | 42657181071, pip graph | Lines 117–121 skip a missing manifest. Commit c81723999 moved the case-study copy out of discovery. Reintroducing historical input as a live dependency would be incorrect. See the managed warning below. |
| Dec 23 15:27 and Dec 24 09:10 | 3f86e3fca, 9ea559de5 | The image probe started exercising manager repair and Docker status persistence. The package and source checkout have different dependency trees. |
| Dec 24 17:09 | 51631466365, Formal AI Draft | Session line 13282 reports an unresolved runtime sessions.json reference and 58 unverified requirements on issue 4439. Lines 14686–14689 and 14775 in the Actions log show exit 5 and the final receipt. |
| Dec 24 20:31 | 51662097364, Dependabot Health | Line 272 identifies PR 4245 as belonging to a retired group. It needs a maintainer decision, but cannot block updates for the current groups. Existing health fixtures verify both cases. |
| Dec 25 11:08 | 51775426167, cleanup | Lines 308–318 show required deletion, 2,288 PRs scanned and 1,384 protected branches in 15 seconds. The job had time left. |
| Dec 25 13:59 | f399fe8ac, Workflows 51796162495 and Security 51796162621 | Actionlint, ShellCheck, zizmor and audit passed. Replaying the SARIF gate on both downloaded reports found zero findings (`artifacts/validation.txt`). Dependency review is PR-only. |
| Dec 25 13:59 | 51796162514, links | Line 296 discards lychee-51564519059-1 at age 1d 3h 37m 45s. Lines 314–319 and the artifact show 2,436 inputs, 2,423 successful, 13 excluded, zero errors. |
| Dec 25 13:59–14:19 | 51796162624, Checks and release | Lines 4691–4697 show zero stale lock entries and 274/277 current declarations. The other three follow the explicit router and native CLI exceptions in issues 3395 and 4027. DinD and standard fail at 67025 and 69888, exit at 67080 and 69943. Line 70347 correctly blocks the release. CLI help warnings and deliberately failing test fixtures do not represent additional failed jobs. |
| Dec 25 14:19 | 51798679872, E2E | Line 38 explains why ENABLE_REAL_GITHUB_E2E skipped the matrix. Only the notice ran. There is no evidence of a real agent run here. Enabling live mutations requires an explicit operational decision. |
| Dec 25 14:33 | 51800363169, Helm | Line 135 finds no version update for the configured mutable latest tag. This result says nothing about digest stability. Both this and the pip job warn at line 68. |
| Dec 25 14:56 | 51803191937, draft for issue 4441 | Session line 31146 records 67 unresolved references including an Actions URL fetch failure and repeated workflow source budget exhaustion. Lines 32844–32847 and 32933 record the rejection and final receipt. |
| Dec 25 15:28–15:34 | 51807218010, 51807218092, 51807877120 | The first two checked a placeholder. The [checks-only dispatch](https://github.com/link-assistant/hive-mind/actions/runs/51807877120) on 09cf977d4 explicitly requested standard, DinD and Coolify. See [current checks](https://github.com/link-assistant/hive-mind/pull/4443/checks) for subsequent commits. |

## Requirements and verification

1. **Fix image errors everywhere and catch them before publication.** The read-only build context excludes node_modules. At line 196 in `experiments/issue-4271/start-command-list.mjs`, status must be executed. The store sanitizes strings through `src/hive-manager/lib/terminal.mjs`. The lazy credentials import in `src/lib/logging/sanitize/sensitive-data-sanitizer.mjs` resolves from its own file. Missing credentials code triggers the safe ERR_SANITIZATION replacement even on this ordinary string. The source tests already install dependencies and the PR Docker builds are opt-in, explaining the coverage gap. See `missing-dependency.txt`, `probe-*.txt` and `launcher-*.txt`. Standard, DinD and Coolify now install the existing hive-source helper before the probe and pass the installed manager. E2E installs the locked production tree before probing its copy. Source tests still exercise the checkout. Copying host dependencies would reduce reproducibility. Disabling sanitization would invalidate this test. The fast image check runs `tests/image-launcher-4430.test.mjs` on both launcher layouts and all four recipes.
2. **Fix misleading passes and cache warnings.** The link workflow restored any prior cache despite Lychee's one-day limit. Its new UTC date prefix bounds reuse and the per-attempt suffix allows refreshed results. Keep the age guard, nonempty report and failed-status exclusion. See `links-*.txt` and `tests/links-workflow-lychee-4025.test.mjs`. A second false pass was reproducible with `NEEDS_JSON='{}' bash scripts/check-pipeline-status.sh`. The original parser produced no failures for an empty map, arrays and some malformed IDs. Now one checked parse rejects malformed input. Links, Security, Workflows and Checks and release declare jobs required for the event, including requested image checks. Conditional jobs and an evidenced superseded synchronization remain valid. Failure, unknown result, missing required result and independent cancellations are covered by `tests/ci-integrity-2150.test.mjs` and `gate-*.txt`.
3. **Verify cleanup scope before any policy change.** The previous scan added matching PR heads to the set used for finding more fixtures. PR order and a fork sharing a name could implicate unrelated work. The new test would have closed PRs 2, 3 and 8 incorrectly. Match direct fixtures only, distinguish fork heads, preserve shared branches, and check a closed solver PR's SHA against a paginated branch inventory. Reuse the fallback branch list when available. Both orders, deleted and reused names, ruleset failures, budget and preview behavior are covered in `tests/cleanup-task-fixtures-*.test.mjs` and `cleanup-*.txt`. A read-only comparison of 3,047 remote refs and 2,290 PRs found 1,112 fixtures and 272 direct same-repository heads. Every associated SHA matched its closed PR and no candidate was used by an open PR. See `fixture-refs.tsv.gz`. This snapshot is evidence only.
4. **Keep mandatory cleanup actionable.** [Ruleset 21204104](https://github.com/link-assistant/hive-mind/rules/21204104) forbids deletion on ~ALL without exclusions or bypasses (`ruleset.json`). A repository administrator must review a fresh preview and allow narrowly scoped deletion of verified disposable refs, preserving force-push protection and ordinary issue branches. Then rerun required cleanup. This remains blocked. No rule was weakened. Dry runs report retained branches and main still fails with instructions. Increasing the timeout cannot change that outcome.
5. **Investigate rejected drafts.** Both sessions ran image 2.63.2, agent 0.30.0 and [latest backend 0.359.10](https://github.com/link-assistant/formal-ai/releases/tag/v0.359.10). Each receipt records available infrastructure, unresolved references and no requested implementation. The session files capture pre-upload evidence. The final annotations include the upload. The attach-logs security notice is intentional. Preserve the rejection under the [draft policy](../../../../../../docs/FORMAL-AI-DRAFTS.md). The backend needs to distinguish runtime files, collect authenticated Actions evidence and batch source reads. [Formal AI 1719](https://github.com/link-assistant/formal-ai/issues/1719) contains the two replay cases and a workaround. Backend resolution remains blocked. The local draft and outcome fixtures verify the receipt handling.
6. **Account for managed warnings.** The [Dependabot action](https://github.com/github/dependabot-action/blob/d2cc5de30c2d9fd70730ccd8e8c7b0d90297a6b6/src/container-service.ts#L51-L54) invokes update-ca-certificates inside the updater. Rehash expects a single certificate per file. An aggregate CA file produced the same warning locally and removing the bundle from the scan produced the same hash links without it. Both exited zero. See `ca-rehash.txt` and the [Helm reproduction](https://github.com/dependabot/dependabot-core/issues/16738#issuecomment-8070226673). The image owner must separate the scan inputs from the bundle. Keep TLS validation and real updater failures visible.
7. **Compare all four templates, report shared issues and use one PR.** See below and `reports/` for reproductions, proposed fixes and links. The patch changeset prepares the release. `focused.txt` records 71 passing tests. Existing off-by-default switches include HIVE_MIND_SANITIZER_DEBUG, PIPELINE_STATUS_VERBOSE and CLEANUP_VERBOSE. The available logs and probes identify the causes without enabling permanent verbose output.

### Reproduce the installed manager check

Run in a clean checkout without local node_modules, using a temporary directory outside the repository. The first Bun invocation reproduces the assertion. The second exercises the identical fixture against a packed package with the dependency available. Full image verification uses the release workflow with mode checks and build_docker true.

```sh
p=$(mktemp -d)
(cd "$p" && bun add --backend=copyfile --exact --ignore-scripts start-command@1.0.4 @link-foundation/sensitive-data-sanitizer@2.3.2)
bash src/hive-manager/task/apply-start-command-fixes.sh "$p/node_modules/start-command"
export PATH="$p/node_modules/.bin:$PATH"
bun experiments/issue-4271/start-command-list.mjs "$p/node_modules/start-command" "$PWD/src/hive-manager/task/repair-records.mjs"
a=$(npm pack --ignore-scripts --silent --pack-destination "$p")
tar -xzf "$p/$a" -C "$p" package/src package/package.json package/locales
ln -sf "$p/package/src/cli/hive.mjs" "$p/node_modules/.bin/hive"
bun experiments/issue-4271/start-command-list.mjs "$p/node_modules/start-command" "$(bash scripts/docker-hive-source.sh)/hive-manager/task/repair-records.mjs"
```

[Docker build mounts](https://docs.docker.com/build/cache/optimize/), [Node module resolution](https://nodejs.org/api/modules.html#loading-from-node_modules-folders) and [npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci/) explain the isolation and install order. [Container Structure Test](https://github.com/GoogleContainerTools/container-structure-test) supports command and path checks. The existing Bun fixture also verifies actual status persistence and repair. [GitHub's ruleset documentation](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#restrict-deletions) explains why a workflow permission cannot override the deletion rule.

## Template review and pipeline practices

Each recursive tree in `templates/` records its exact revision and every file and blob. The TSV compares every verified file with f399fe8ac by path and by content anywhere, plus line counts and review topics. The 1,876 files include 360 automation files. `hive.tsv` covers 203 local workflow, automation, image, hook and root inputs including all 17 workflows. Content signals index the review and do not establish semantic equivalence.

| Template | Files | Automation | Identical anywhere | Same path identical / changed / absent | Findings |
| --- | ---: | ---: | ---: | --- | --- |
| [JavaScript](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/tree/72a3856ce59b7c71ffcc7a791da47fc5e707deaa) | 580 | 107 | 36 | 3 / 50 / 527 | Use date-scoped link caches, required jobs and installed-package checks. Empty gate accepted, reported in [384](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/384). |
| [Python](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/tree/d22a817e26884b15314a2244057d44caa358c09f) | 355 | 62 | 27 | 2 / 16 / 337 | Same cache and job practices, read-only fixtures. Empty gate reported in [221](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/221). |
| [Rust](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/tree/73cf342af3746784fd4605865765c9b97d1e9574) | 385 | 93 | 22 | 2 / 19 / 364 | Empty gate and unbounded cache restore reported in [342](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/342). A runner acquisition retry does not fit jobs that actually executed. |
| [C++](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/tree/d91bf24b5d48e170730a8eb50aecae08567978e7) | 556 | 98 | 30 | 2 / 15 / 539 | Adopt the empty-map guard and parser status check from [39](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/issues/39). No matching stale cache restore. |

`templates/gate-check.txt` records exit codes for the same empty input. None uses Hive Manager or this repository's deletion policy. To repeat the file comparison, extract each pinned archive under a common root using the tree file stem as its directory name. From the repository root run

```sh
sed 's,4350/pulls/4351,4441/pulls/4443,;s|"scripts/", ".husky/"|"scripts/", ".husky/", "src/lib/github/automation/"|g' experiments/issue-4350/compare.py | python3 - "$root" f399fe8ac
```

The [CI/CD checklist](../../../../../../docs/CI-CD-BEST-PRACTICES.md) guides the implementation.

- **1–5** Retain change detection, line limits, formatting, static analysis and fast checks. Trigger Links on its shared gate and check image paths before expensive builds.
- **6–10** Use changesets, the proposed merge checkout, existing hooks, conditional publication and serialized writes. Distinguish replaced commit checks from independent cancellations.
- **11–15** Preserve secret scanning, docs and links, native architecture builds, workflow linters, SARIF, lock audit and PR dependency review. Keep checks aligned with the artifacts this project actually ships.
- **16–17** Require preflight on active checks and validate explicit build requests. Separate reproducible code defects from policy restrictions, opted-out jobs, deliberate dependency exceptions and managed container diagnostics.

## Branch verification

On 09cf977d4 the [PR suite](https://github.com/link-assistant/hive-mind/actions/runs/51807883082) passed. In `ci-logs/job-160166937355.log.gz` lines 2821–2822 the hosted standard build completed both manager checks. Lines 3478–3480 record successful runtime verification with no lifecycle phase skipped.

On 37d267ede the [read-only cleanup dispatch](https://github.com/link-assistant/hive-mind/actions/runs/51810419955) confirmed the inventory in 25 seconds. Lines 310–314 show 2,290 PRs scanned and exactly 1,384 retained branches. The Links, Workflows and Security runs succeeded. The PR and manual checks found a Prettier violation in the new cleanup fixture at lines 17829–17831 of run 51810425216 and lines 4315–4317 of job 160174275709. The PR gate correctly failed at line 31474. Commit 0cb1b1b63 documents the groups of test cases so the formatter keeps them distinct. Prettier 3.10.3 passed on all changed JavaScript files and all ten tests in that file passed again.

The other two image jobs in 51807877120 also passed. DinD job 160166937472 lines 2747–2748 verified status reconciliation and resume, and 3549–3551 completed every lifecycle phase. Coolify job 160166500548 lines 2755–2756 and 3007–3008 verified the same manager behavior and the OCR runtime.

At 16:01 on 57d215fed, [Links](https://github.com/link-assistant/hive-mind/actions/runs/51811018943) restored the same-day cache saved by 51810978997. Lines 4766 and 4837–4844 show the new prefix and zero errors on 2,436 inputs. The full source suite in job 160176848600 exposed two missed interactions. At lines 2026–2040 the release workflow exceeded the 1,350-line warning limit by four. At lines 9451–9456 the older VM fixture reported a closed PR with no SHA and no remaining solver ref, yet expected that ref to be deleted. Commit 8c89d34d6 condenses workflow comments to 1,345 total lines, with a deep equality check of parsed YAML before and after. The VM now returns the same solver SHA on the closed PR and current branch. No threshold, deletion assertion or permission was relaxed. See `suite-before.txt` and `suite-after.txt`. Repeat with

```sh
node --test --test-concurrency=1 --test-name-pattern='stale cleanup|extracted-modules' tests/extracted-modules-2198.test.mjs tests/optional-automation-2324.test.mjs
```

The ready and synchronize runs on 57d215fed independently reported these same two failures. Compare 51811019054 lines 44784, 52210 and 71844–71847 with 51810979158 lines 45220, 52646 and 72280–72283. No other test file failed in either run.

On 3af3196d7 the [Docker dispatch](https://github.com/link-assistant/hive-mind/actions/runs/51814433651) passed standard, DinD, Coolify and the source suite. The [PR run](https://github.com/link-assistant/hive-mind/actions/runs/51814438217) had zero stale lock entries at 16:27:54 (line 4564). The registry published synckit 0.12.5 at 16:40:45 UTC (`npm view synckit time --json`). The final recheck correctly failed at 16:46:31, lines 77687–77696. See also `ci-logs/job-160193956264.log.gz` lines 418–427. Updating this development dependency removed its obsolete @dual-bundle/import-meta-resolve entry. A separate full npm lock refresh yielded a byte-identical lockfile. The [repeat on 334dfc73a](https://github.com/link-assistant/hive-mind/actions/runs/51817641022) passed with the freshness checks unchanged.

A standalone change to the shared status script previously yielded both workflow=false and code=false. A PR opting into Docker verification could also skip the selected job without the terminal gate noticing. The detector now reports a workflow change for that script. The release gate checks the selected source jobs and opted-in images. See `selection-before.txt` and `selection-after.txt`. Reproduce the 16 checks with

```sh
node --test --test-concurrency=1 tests/issue-3785-{release-image-gate,image-gate-selection}.test.mjs tests/ci-integrity-2150.test.mjs tests/test-docker-release-order.mjs
```
