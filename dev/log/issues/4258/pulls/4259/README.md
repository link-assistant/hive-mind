# CI monitoring when GitHub Actions is disabled (issue #4258)

A solve session for [G-Ivan-A/mango_ba_prompts PR #520](https://github.com/G-Ivan-A/mango_ba_prompts/pull/520) finished its work and then waited for CI for more than three hours (`⏳ Monitoring for 184m 19s`, check #84). The pull request had no check runs. Three `workflow_dispatch` runs on its HEAD commit stayed `queued` with zero jobs. GitHub Actions was disabled for the repository. This folder holds the data collected for the case, the root causes, the requirement-by-requirement solution and the evidence that it works. [Issue #4258](https://github.com/link-assistant/hive-mind/issues/4258) · [PR #4259](https://github.com/link-assistant/hive-mind/pull/4259)

## Collected data

| Path | Contents |
| --- | --- |
| `github/issue-4258*.json`, `github/pr-4259-*.json` | The issue, its comments, and the conversation comments, inline comments and reviews of this pull request. |
| `solve-session-log-gist.txt` | The solve session log of PR #520 (the gist linked from the issue). |
| `github/mango_ba_prompts/pr-520.json`, `pr-520-files.txt` | The pull request (base, head, fork, merge state) and its changed files. |
| `github/mango_ba_prompts/actions-runs-pr-520-head.json` | The workflow runs of the HEAD commit `07d0a45`: three `workflow_dispatch` runs, all `queued` since 12:51:50 UTC. |
| `github/mango_ba_prompts/actions-run-jobs-counts.txt` | `jobs.total_count` of each of those runs: 0. |
| `github/mango_ba_prompts/actions-workflows.json`, `workflows/*.yml` | The workflow list (every workflow `state: "active"`) and the three workflow files at the PR head. |
| `github/mango_ba_prompts/actions-permissions.txt` | `GET /repos/G-Ivan-A/mango_ba_prompts/actions/permissions` with a non-admin token: HTTP 403. |
| `github/mango_ba_prompts/repository.json` | `has_actions: null`, `visibility: public`. |
| `github/mango_ba_prompts/actions-reprobe-after-merge.txt` | The re-probe made while solving, after the pull request had been merged by hand. |
| `github/hive-mind/*.json` | The same probes against a repository with Actions enabled, for comparison. |
| `ci-logs/local-merge-blockers-main.log`, `ci-logs/local-merge-blockers-branch.log` | The end-to-end replay of PR #520 (`getMergeBlockers` and `waitForCI` against a fake `gh`) on `main` (4 of 5 fail: `ci_pending` and `timeout`) and on this branch (5 of 5 pass). |
| `ci-logs/local-issue-4258-tests-branch.log` | All 47 new tests on this branch. |

## Timeline (UTC, 2026-12-09)

| Time | Event |
| --- | --- |
| 12:35:37 | The solve session starts for issue G-Ivan-A/mango_ba_prompts#518 (`--tool codex`, `--attach-logs`). |
| 12:36:43 | Draft PR #520 is created. `statusCheckRollup` is `[]`. |
| 12:49:29 | The AI marks the PR ready. `mergeStateStatus` is `CLEAN`, still with no checks. |
| 12:51:50 | Three `workflow_dispatch` runs (GitHub Pages, Validate governance, KB pipeline) are created for the HEAD commit. They stay `queued` with 0 jobs, and their run pages answer 404. |
| 13:05 | The session ends and the watch loop (`watchUntilMergeable`) starts. Each check logs `status=no_checks`, finds 3 PR-relevant active workflows and 3 workflow runs, and waits for them "to publish check-runs". |
| ≈16:09 | Check #84, 184 minutes in. The loop would have waited up to the 24-hour watch timeout. |
| 16:21:13 | Issue #4258 is opened. `https://github.com/G-Ivan-A/mango_ba_prompts/actions` answers 404, and the repository page has no Actions tab. |
| 16:29:07 | PR #520 is merged by hand. |
| 16:29:10 | `push` runs on `main` start and complete (Validate governance and KB pipeline `success`, GitHub Pages `failure`). Actions had been re-enabled by then. |
| Re-probe (this work) | `/actions` answers 200, the Actions tab is back, and the run page of 48306038629 answers 200. The three `workflow_dispatch` runs are still `queued` with 0 jobs (`updated_at` unchanged). |

The re-probe matters for the design. Runs that were dispatched while Actions was off do not start when Actions is turned back on, so a queued 0-job run is not evidence that Actions is *currently* disabled. And an out-of-band run is never part of a pull request's merge state. So the fix treats the two signals separately: the repository-level Actions probe decides `actions_disabled`, out-of-band runs are ignored, and PR runs that never start are bounded by the ghost-run stop.

## Root causes

The issue's audit lists six gaps. Each was confirmed in the `main` source (v2.52.0) before changing it.

1. **No detection of disabled Actions.** `getActiveRepoWorkflows` relies on `GET /actions/workflows`. That endpoint keeps returning `state: "active"` for every workflow when Actions is disabled (see `github/mango_ba_prompts/actions-workflows.json`). Nothing queried `actions/permissions`, `has_actions` or the public pages.
2. **`no_checks` skipped the stuck-run monitor.** `watchUntilMergeable` only called `stuckCiMonitor.onPendingWorkflowRuns` when `ciStatus.status === 'success'`, so neither the #4048 ghost-run recovery nor the #4091 bounded wait ever ran for a PR with no check runs.
3. **Out-of-band runs counted as PR runs.** `getMergeBlockers` (both the `no_checks` and `success` branches) and `onPendingWorkflowRuns` used every run of the HEAD SHA. In PR #520, the three `workflow_dispatch` runs made `workflowRuns.length > 0` true, which skipped `checkWorkflowsHavePRTriggers` and returned `ci_pending` on every check. `OUT_OF_BAND_EVENTS` existed, but only `checkCIConsensus` and `checkPRCIStatus` used it.
4. **`action_required` handled differently in every helper.**
   - `getDetailedCIStatus` counted it as a failure, which restarted the AI.
   - `checkPRCIStatus` left it out of both pending and failed, so it became `unknown` and `waitForCI` polled for 30 minutes. A fork run waiting for approval has no check run at all, so `waitForCI` saw `pending` and also waited out its timeout.
   - `getMergeBlockers` treated a `no_checks` commit with `action_required` runs as "no CI triggered", so the PR could be reported mergeable.
   - `waitForCommitCI` and `evaluateBranchCIHealth` counted it as success.
   - `checkWorkflowApprovalStatus` looked at the last five runs of the whole repository instead of the HEAD commit.
5. **Regex workflow scanning.** `checkWorkflowsHavePRTriggers` matched four regular expressions against the YAML text. A commented-out trigger counted. `branches`, `paths`, `types` and fork rules were ignored. A failed lookup returned `hasPRTriggers: true` with no way to tell it apart from a real answer.
6. **Duplicated decisions.** Each waiter (`watchUntilMergeable`, the streaming handler, `waitForCI`/`waitForBranchCI`, `waitForCommitCI`, `checkBranchCIHealth`, `/fix`'s `waitForDefaultBranchCi`) had its own state rules. The streaming handler (`--auto-input-until-mergeable` for `claude`, `agent` and `antigravity`) passed a constant `checkCount = 1` and only forwarded `ci_failure` and `not_mergeable`.

## Requirements, solutions and verification

| # | Requirement (issue text) | Solution | Verification |
| --- | --- | --- | --- |
| R1 | Detect disabled Actions: `actions/permissions` `{enabled:false}`, and on 403 fall back to `/actions` 404, a missing `data-tab-item="actions"` or a 404 run page. | `src/ci-state/lib/actions-availability.mjs` `probeActionsAvailability` tries the signals strongest first: `actions/permissions`, then `has_actions === false`, then (public repositories only, without credentials) `/actions` 404, a 404 queued-run page and a missing Actions tab. Anything inconclusive is `unknown`, and callers then keep their bounded waits. Results are cached for 5 minutes (1 minute for `unknown`). | `tests/issue-4258-ci-state.test.mjs`: 200 `{enabled:false}` and `{enabled:true}`; 403 then `/actions` 404 (the PR #520 case); run page 404; missing tab; private repository → `unknown`; `has_actions=false`; cache. |
| R2 | Scan `.github/workflows/*.{yml,yaml}` properly: branches, paths, paths-ignore, types, fork vs same-repo, comments. | `src/ci-state/lib/workflow-triggers.mjs` parses each file with `yaml` and normalizes `on:` (string, list or map). `src/ci-state/lib/filter-pattern.mjs` implements GitHub's filter-pattern cheat sheet (`*`, `**`, `?`, `+`, `[]`, `!` with last-match-wins, `\` escapes). `checkWorkflowsHavePRTriggers` (`src/github-merge-ci-signals.lib.mjs`) reads the files at the PR head with the PR's base branch, head branch, fork flag and changed files, and reports `skippedWorkflows` with reasons and `lookupFailed` separately. | `tests/issue-4258-ci-state.test.mjs`: the three PR #520 workflows trigger; commented triggers ignored; `branches` and `branches-ignore`; `paths` and `paths-ignore` (unknown file list → assume a match); `types`; `push` for a same-repo PR but not for a fork; tags-only `push`; non-PR events; an unparseable file counts as triggered. `experiments/4258-mango-workflow-triggers.mjs` replays the saved workflows. |
| R3 | Actions disabled and the PR would trigger CI: stop `watchUntilMergeable`, `waitForCI`, `waitForDefaultBranchCi` and the restart loop at once; warn on the console, Telegram and the PR; say manual action is required and `--auto-merge` is blocked; suggest enabling Actions or merging by hand. | `findTerminalCommitCiBlocker` (`src/ci-state/lib/pull-request-ci.mjs`) returns an `actions_disabled` blocker when no PR run has started, the probe says `disabled` and the workflows would run. `getMergeBlockers` returns it, and `watchUntilMergeable` stops through `findTerminalCiBlocker` → `stopWatch` → `reportAutomationStop`, which writes the console warning and PR comment (new `actions_disabled` entry in `src/automation-stop-reporting.lib.mjs`). The Telegram completion message replays the stop (`src/ci-stop-telegram.lib.mjs`). `waitForCI` (`--auto-merge`, `/merge`, the Telegram merge queue) asks the same `findTerminalCommitCiBlocker` with the HEAD runs whenever no check is registered; `waitForBranchCI` (merge queue target branch), `waitForCommitCI` and `/fix`'s `waitForDefaultBranchCi` also return `actions_disabled` at once. The streaming handler forwards it to the AI once. | `tests/issue-4258-merge-blockers.test.mjs` runs the real `getMergeBlockers` against a fake `gh` that replays the PR #520 data: `actions_disabled` with `terminal: true`, on `main` `ci_pending`; the real `waitForCI` stops after one poll, on `main` it times out. `tests/issue-4258-ci-waiters.test.mjs`: the other waiters stop at once. `tests/issue-4258-ci-state.test.mjs`: the message text and the Telegram replay. |
| R3b | Actions disabled but the PR would not trigger CI: do not block. | `assessCiReachability` only returns unreachable when the workflows would trigger. A failed workflow lookup counts as "would trigger", the safe side. | `findTerminalCommitCiBlocker` test: the PR #520 runs with a would-not-trigger PR give no blocker. |
| R4 | Never wait indefinitely on disabled Actions, `action_required`, long-queued 0-job runs, out-of-band events, `startup_failure` or billing limits. | Disabled Actions and `action_required` are terminal (R3, R5). `startup_failure` is a failure in the shared classification. `onPendingWorkflowRuns` now runs for `no_checks` too, and `decideGhostRunStop` (`src/github-ci-unstarted-runs.lib.mjs`) stops with `ci_not_started` once every incomplete PR run is a ghost run older than `HIVE_MIND_STUCK_PENDING_RUN_STOP_MINUTES` (120 by default). Billing limits already stopped the watch loop (#1314). The streaming handler now forwards `billing_limit` too. | Waiters test: `startup_failure` → `failure`; a ghost PR run stops with `ci_not_started`; out-of-band runs are logged once and never cancelled or re-run. |
| R5 | `action_required` (status or conclusion): never restart the AI, never `unknown`, never mergeable; an explicit `ci_approval_required` stop. | `src/ci-state/lib/states.mjs`: `isApprovalRequired` checks both fields and `summarizeCheckStates` returns `approval_required` unless a real failure outranks it. `getDetailedCIStatus`, `checkPRCIStatus`, `waitForCI`, `waitForCommitCI`, `evaluateBranchCIHealth`, `checkCIConsensus` and `checkWorkflowApprovalStatus` use it. `getMergeBlockers` returns `ci_approval_required` for PR runs or checks waiting for approval, without probing Actions. | Approval as run status, run conclusion and check conclusion in the state, waiter and end-to-end tests (including `waitForCI` with a `pull_request` run awaiting approval and no check run); an out-of-band approval is ignored. |
| R6 | `no_checks` calls `onPendingWorkflowRuns` and ghost detection; exclude `OUT_OF_BAND_EVENTS` everywhere. | `splitRunsByRelevance` is used in `getMergeBlockers`, `onPendingWorkflowRuns`, `checkCIConsensus`, `waitForCommitCI`, `waitForBranchCI`, `waitForDefaultBranchCi`, `evaluateBranchCIHealth` and `checkWorkflowApprovalStatus`. Out-of-band runs are logged as "Ignoring out-of-band runs". | `checkCIConsensus` agrees for `no_checks` with the PR #520 runs and disagrees for a queued `pull_request` run; the stuck-run monitor test runs with `no_checks`. |
| R7 | One shared, deduplicated CI-state analyzer for every tool and path. | `src/ci-state/` (`index.mjs` re-exports `states`, `filter-pattern`, `workflow-triggers`, `actions-availability`, `decision`, `pull-request-ci`). Every waiter listed in the issue imports it. Restart tools (`codex`, `opencode`, `gemini`, `qwen`, …) go through `watchUntilMergeable`, and streaming tools through the handler, and both decide on the same `getMergeBlockers` blockers and `TERMINAL_CI_BLOCKER_TYPES`. | Waiters test "parity": the restart loop and the streaming handler treat exactly the same blocker types as terminal. |
| R8 | Unit tests for all of the above. | 47 tests in three files, all with fakes and no network. | `ci-logs/local-issue-4258-tests-branch.log`. |
| R9 | Collect the data in `./dev/log/issues/4258/pulls/4259`, write a case study with online research, list requirements, propose solutions and check existing libraries. | This folder. | — |

## Existing libraries and references

| Need | Candidates checked | Decision |
| --- | --- | --- |
| Parse workflow YAML | [`yaml`](https://www.npmjs.com/package/yaml) (eemeli), [`js-yaml`](https://www.npmjs.com/package/js-yaml), [`@actions/workflow-parser`](https://www.npmjs.com/package/@actions/workflow-parser) | `yaml` 2.9.1 as a direct dependency. It has no dependencies of its own and parses YAML 1.2, so `on:` stays a string key, as GitHub reads it. YAML 1.1 parsers such as PyYAML turn `on` into the boolean `true`. `js-yaml` is only a transitive dependency of this package. `@actions/workflow-parser` (from [actions/languageservices](https://github.com/actions/languageservices)) validates against GitHub's workflow schema and expands templates. That is more than trigger matching needs, and it is not itself a matcher for branch and path filters. |
| Filter patterns | [`minimatch`](https://www.npmjs.com/package/minimatch) (already a dependency), [`picomatch`](https://www.npmjs.com/package/picomatch), [nektos/act `pkg/workflowpattern`](https://pkg.go.dev/github.com/nektos/act@v0.2.57/pkg/workflowpattern), [actionlint `glob.go`](https://github.com/rhysd/actionlint/blob/main/glob.go) | A small own converter that follows act's `workflowpattern`. GitHub's syntax is not a shell glob: `?` and `+` quantify the preceding character instead of matching any character, and `!` patterns are evaluated in order with the last match winning. minimatch and picomatch implement shell semantics, so they would match differently. |
| Is Actions enabled? | [REST: GitHub Actions permissions](https://docs.github.com/en/rest/actions/permissions) | `GET /repos/{owner}/{repo}/actions/permissions` returns `enabled`, but only to tokens with administration read access; collaborators get 403 (`github/mango_ba_prompts/actions-permissions.txt`). No public API reports the state to other users, hence the page probes for public repositories. |
| Trigger rules | [Workflow syntax, filter-pattern cheat sheet](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#filter-pattern-cheat-sheet), [Events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) | `branches` and `branches-ignore` cannot both be used for the same event. A workflow runs only when both branch and path filters are satisfied. A workflow skipped by its filters leaves its required checks pending, which the merge state reports but no wait can resolve. |
| Approval | [Approve runs from forks](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/approve-runs-from-forks) | Runs from first-time contributors or forks can wait for a maintainer with write access, and unapproved runs are deleted after 30 days. `pull_request_target` runs are not gated. Only a person can approve, so the AI is never restarted for it. |

## Reproduction

On `main`, copy the three test files and the two fixtures from this branch and run:

```sh
node --test tests/issue-4258-merge-blockers.test.mjs
```

`getMergeBlockers` returns `ci_pending` in both cases, the blocker the watch loop waited on for 184 minutes, and `waitForCI` runs into its timeout (`ci-logs/local-merge-blockers-main.log`, 4 of 5 fail; the fifth checks that a wait with Actions enabled stays a wait). On this branch the same tests return `actions_disabled` for the PR #520 data and `ci_approval_required` / `approval_required` for an `action_required` run (`ci-logs/local-merge-blockers-branch.log`).

## A CI failure along the way: the models.dev request without a deadline

The PR's `test-suites` job (run 48366507673) failed `tests/solve-dry-run-4161.test.mjs` once. Its orphan scenario printed everything up to `Switched to a new branch 'issue-16-abcd1234'` and was then killed by the test's 30 s timer (`143 !== 0`). Locally it passed.

- **Investigation:**
  - An active-handle dump of the dry-run process showed one open `TLSSocket` after all the output.
  - Tracing `tls.connect` gave the chain `solve.mjs` → `executeAgent` (`src/agent.lib.mjs`) → `checkModelVisionCapability` → `fetchModelInfo` → `https.get('https://models.dev/api.json')`.
  - That request had no deadline. Neither did the copy in `src/models/index.mjs`.
- **Cause:** the code is the same on `main`. The failure shows up whenever models.dev stalls for the runner.
- **Reproduction:** `experiments/issue-4258/stall-models-dev.preload.mjs` makes models.dev stall. With it, the orphan scenario fails at 30 s with exit 143 on the old code, and passes in 13 s with the deadline.
- **Fix:**
  - `fetchModelsDevApi` in `src/model-info.lib.mjs` now has one overall deadline: `HIVE_MIND_MODELS_DEV_TIMEOUT_MS`, 10 s by default. It also rejects on HTTP errors, and a `get()` that throws does not leave the timer running.
  - `src/models/index.mjs` reuses it.
  - The 4161 fixture preload now refuses models.dev, as it already refused `fetch`.
- **Test:** `tests/model-info-deadline-4258.test.mjs` holds a real local HTTP connection open, once before the headers and once mid-body, and checks that the fetcher gives up at the deadline.

## Remaining limits

- For a private repository with a non-admin token, nothing reliable tells whether Actions is disabled: the probe returns `unknown`. A PR there whose runs never start is still stopped by the ghost-run limit (`ci_not_started`), but only after `HIVE_MIND_STUCK_PENDING_RUN_STOP_MINUTES`, not immediately.
- Job-level `if:` conditions are not evaluated. A workflow whose every job would be skipped still counts as triggered, which keeps a disabled-Actions stop on the safe side.
- When GitHub truncates the changed-file list, path filters are assumed to match.
- The page probes depend on github.com HTML (`data-tab-item="actions"`). The `/actions` 404 and the run-page 404 are checked first, and the tab is only used when `/actions` did not answer.
