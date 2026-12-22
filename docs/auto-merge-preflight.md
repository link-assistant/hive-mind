# Auto-merge preflight and incomplete sessions

Before monitoring a pull request, solve checks the requested base branch, fork mode and repository permissions. A confirmed read-only result requires a maintainer. If GitHub returns an empty or malformed permission result, or the lookup fails, solve reports that it could not verify access.

Read-only GitHub commands retry transient network failures, including Go HTTP EOF, using the existing backoff. The settings are `HIVE_MIND_MAX_GITHUB_TRANSIENT_RETRIES` and `HIVE_MIND_INITIAL_GITHUB_TRANSIENT_DELAY_MS`. With `--verbose`, check the command, attempt number, GitHub error and monitoring state. A lost comment response leaves delivery uncertain. Check the PR before manually retrying.

With `--auto-merge`, an issue closed as completed or duplicate still permits merging when all other checks pass. Use `--no-auto-merge-completed-issues` or `--no-auto-merge-duplicate-issues` to hold either kind. An issue closed as not planned holds merging unless you set `--auto-merge-not-planned-issues`. A missing or unknown closure reason always holds merging. These switches do not enable auto-merge on their own.

If closure is the only blocker for a ready PR, solve leaves the PR and branch intact, posts next steps and exits 0 with the decision `held` (`issue_closed`). Other merge blockers or a failed notice still cause exit 1. An unresolved verification failure also makes the session incomplete, even if merging later succeeds. The final progress event records the merge stop reason, whether the blocker notice failed and whether verification was inconclusive. Telegram reads that event from the session log. Only a running watch loop produces a monitoring-continues footer.

Run the offline reproduction with `node tests/issue-4317-auto-merge-eof.test.mjs`. Its fake GitHub CLI simulates the failed user lookup, unavailable permissions and lost comment reply from PR #154, then exercises recovery.

## Outside fork pull requests

When you continue a PR by URL or through `--auto-continue`, solve checks whether the fork allows maintainer edits before setting up the workspace. It rechecks before new sessions, including restarts and resumes. The fork owner's own runs and same-repository branches do not need that grant. The older maintainer push option remains accepted. Neither `--auto-fork` nor `--auto-merge` overrides the check.

If edits are disabled or unconfirmed, solve stops with a nonzero status. Check the PR for a notice to the fork and upstream maintainers. If GitHub access failed, restore it first. The fork owner can enable maintainer edits and rerun solve. Review [GitHub's warning about workflow and secret access](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/allowing-changes-to-a-pull-request-branch-created-from-a-fork) before enabling edits. Otherwise the author can push fixes or a maintainer can close or replace the PR. For an editable outside fork, the user prompt asks the solver to inspect all changes for security threats and fix suspicious behavior.

### Emergency merge

`solve https://github.com/OWNER/REPO/pull/NUMBER --unsafe-forced-auto-merge` attempts an immediate administrative merge without a working session. It skips solver review, security, issue-completion and CI checks. This can ship malicious changes or break releases. Inspect the changes independently first. Only use this option if you accept those risks and can repair CI/CD failures or revert immediately after merge.

The option defaults to off and requires an explicit PR. It uses [gh pr merge](https://cli.github.com/manual/gh_pr_merge) with `--admin --merge --match-head-commit`, respects an explicit `--base-branch`, and checks the merged state afterward. GitHub may still refuse, for example for conflicts, draft status, rules or missing privileges. Failure ends the command without launching the solver. Dry runs and command preparation make no merge attempt.
