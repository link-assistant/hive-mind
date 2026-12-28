# Dependabot merge CI/CD

[Issue #4457](https://github.com/link-assistant/hive-mind/issues/4457) · [PR #4459](https://github.com/link-assistant/hive-mind/pull/4459) · [Issue snapshot](issue.txt) · [API observations](observations.txt) · [Regression results and CI excerpt](verification.txt)

## Incident and scope

The draft at `871e33cc5` contained a plan and session logs. The [issue edit](issue.txt) added the research and evidence requirements. There were no issue comments, sub-issues or review requests when this investigation started. The earlier draft recorded no implementation. This study and the code, tests, guidance and release changeset belong to the same PR.

The shared merge loop already serializes head-pinned merge requests without waiting for builds. [PR #3414](https://github.com/link-assistant/hive-mind/pull/3414) introduced that behavior. [PR #3864](https://github.com/link-assistant/hive-mind/pull/3864) added recreation and [PR #4062](https://github.com/link-assistant/hive-mind/pull/4062) added checks for superseded updates and blocked rebases. Each successful merge still produces a separate base push. The loop saved pre-merge check summaries but had no mapping from a landed PR to its push workflows. The wait before starting the solver could therefore include multiple redundant builds. Turning off that wait leaves the builds running.

## Field observations

On December 28, 2026 we read GitHub's pull and paginated workflow APIs for two merged Dependabot PRs in the repository used in earlier investigations. No run was changed. The [selected fields](observations.txt) distinguish the PR head from the merge commit.

- [links-notation #486](https://github.com/link-foundation/links-notation/pull/486) merged on December 26 at 17:14:28 UTC. Two seconds later, CI, BOM and dependency freshness started on the same merge SHA. One failed and two passed. A single cancellation per PR would miss two runs. This shows the fan-out, without attributing that merge to a particular client.
- [links-notation #517](https://github.com/link-foundation/links-notation/pull/517) had 86 records on the merge SHA. Four were dispatches, one scheduled, one dynamic and 80 triggered by workflow completion. The SHA alone cannot establish that a run is a push build. A branch-wide cancellation would also reach other contributors' work.
- Reproduce the data read with `gh api repos/link-foundation/links-notation/pulls/486` and `gh api 'repos/link-foundation/links-notation/actions/runs?head_sha=4f0c4bf957a27cdb2704c16e1d7beeccc50308dd&event=push&per_page=100' --paginate`. The snapshot preserves the observations across retention expiry.

## Requirements, decisions and checks

| Request | Options and execution plan | Verification |
| --- | --- | --- |
| Merge all eligible Dependabot updates quickly by default | Keep the shared oldest-first loop and the existing merge methods, pinned heads, admin retry and rule handling. If the initial search returns 100 PRs, paginate open PRs and load missing Dependabot entries before the first merge changes page boundaries. Apply CI management to the initial pass, delayed merges and issue reconciliation. Avoid waiting for build results. | The #3413, #3863 and #4061 suites cover CLI and Telegram routing, dry run, opt-out, conflicts, supersession and rules. The #4457 suite covers a 101-PR batch and both later merge paths. |
| Skip every intermediate merge's CI/CD immediately | A skip marker prevents creation but removes the recovery target. Instead, read the confirmed merge and request cancellation of every visible active Actions push run before the next attempt. Rescan after a successor lands for late indexing. | The paginated fixture checks ordering, active states, multiple runs, delayed discovery and isolation from other refs, SHAs, events and manual reruns. |
| Keep CI/CD on the last merged PR | Track success per base because a push to one branch cannot validate another. Compare merge times when observing an external merge. A draft or unconfirmed merge cannot displace the winner. | Single PR, multiple bases, queued merge, wrong head/base and out-of-order recreation tests. |
| Restart the previous PR's CI/CD when the final merge fails | Save accepted cancellation IDs and attempts. At the end of each pass, including early exit, inspect only the latest winner for each affected base. Rerun its cancelled attempts once. Earlier failures and skipped candidates need no special indexing. | The failed-tail cases include two consecutive failures, asynchronous settlement, multiple workflows, an already completed run, a newer attempt and a permission failure. |
| Gather local data, research components and document plans in this session | Keep the edited request, API samples, regression outputs and CI evidence beside the earlier session log. Compare GitHub and third-party approaches below. | Linked files above, implementation and automated tests in #4459. |

## Component research and constraints

[GitHub's skip instructions](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/skip-workflow-runs) suppress push and pull request workflow creation and can leave required checks pending. A skipped workflow has no ID for recovery. Commit-message control also varies with the merge method. A replacement empty commit or a manual dispatch would change the SHA or event and could miss push-only workflows.

[GitHub CLI merge](https://cli.github.com/manual/gh_pr_merge) may enqueue a pull request. The [pull request API](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request) describes the test SHA before merge and the resulting merge, squash or rebase SHA afterward. Confirming the base, head and merged state avoids cancelling on a synthetic test SHA. The [Actions API](https://docs.github.com/en/rest/actions/workflow-runs) supports SHA lookup and cancellation by run ID. Cancellation is asynchronous. [Rerunning](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) preserves the event SHA and ref. This is why the controller waits for a cancelled conclusion before submitting a rerun.

[Native concurrency](https://docs.github.com/en/actions/using-jobs/using-concurrency) and [styfle/cancel-workflow-action](https://github.com/styfle/cancel-workflow-action) can discard older builds when a newer run starts. Both require target workflow configuration, and a shared branch group may cancel unrelated pushes. [actions/github-script](https://github.com/actions/github-script) provides an API client within workflows. Here the installed CLI, injected runner, paginated `getRunsForCommit` and the cancellation-before-rerun pattern in `ci-stuck-runs.mjs` suffice without deploying anything in the target repository.

The operational scope is GitHub Actions push workflows attributable to these merges. PR checks may be required to merge. Dispatches, schedules, downstream workflows, external providers and unrelated pushes have separate triggers. Cancellation requires Actions write access and cannot undo steps already executed. Empty second scans share one retry after a one-second delay at the end of the pass. Late indexing beyond that window can escape cancellation. Recovery polls up to 15 times at one-second intervals and reports access errors or unsettled requests. A hard process kill cannot execute cleanup. The tests use injected GitHub responses to avoid changing external repositories.

## Reproduction

Run `node --test --test-concurrency=1 tests/fix-dependabot-*.test.mjs` with dependencies installed. The new suite is in the default CI suite. Its first case models three merges and two active push workflows each. The initial code made only merge calls. The corrected sequence cancels both runs after each of the first two merges and leaves the third alone. In the failure case both normal and admin attempts fail at the end, and only the second merge's cancelled workflow restarts.

The draft's unrelated link failure came from an expired job URL in CHANGELOG.md. Run 52321409589 reported it at line 528 and failed the pipeline at line 842. The job API returned HTTP 404. The changelog now points to the repository's saved #1724 log. The approval-gated checks on the draft had no jobs or logs. The dispatched release, security and workflow checks passed on that original SHA.
