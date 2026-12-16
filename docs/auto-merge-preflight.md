# Auto-merge preflight and incomplete sessions

Before monitoring a pull request, solve checks the requested base branch, fork mode and repository permissions. A confirmed read-only result requires a maintainer. If GitHub returns an empty or malformed permission result, or the lookup fails, solve reports that it could not verify access.

Read-only GitHub commands retry transient network failures, including Go HTTP EOF, using the existing backoff. The settings are `HIVE_MIND_MAX_GITHUB_TRANSIENT_RETRIES` and `HIVE_MIND_INITIAL_GITHUB_TRANSIENT_DELAY_MS`. With `--verbose`, check the command, attempt number, GitHub error and monitoring state. A lost comment response leaves delivery uncertain. Check the PR before manually retrying.

A solution draft can exist even when auto-merge stops. In that case solve exits with code 1 and reports the blocker. An unresolved verification failure also makes the session incomplete, even if merging later succeeds. The final progress event records the merge stop reason, whether the blocker notice failed and whether verification was inconclusive. Telegram reads that event from the session log. Only a running watch loop produces a monitoring-continues footer.

Run the offline reproduction with `node tests/issue-4317-auto-merge-eof.test.mjs`. Its fake GitHub CLI simulates the failed user lookup, unavailable permissions and lost comment reply from PR #154, then exercises recovery.
