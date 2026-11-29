# Issue #4193: show a status while a command waits for GitHub API limits

> In cases we have all our GitHub API limits spent we can get no messages in reply to task execution via `/claude`, `/codex`, `/solve` and so on. … it does not automatically wait for GitHub API limits reset. And produces no visible answer at all in telegram. — [issue #4193](data/issue.json)

- Pull request: [#4197](https://github.com/link-assistant/hive-mind/pull/4197).
- Raw data in [`data/`](data):
  - [issue](data/issue.json) and [issue comments](data/issue-comments.json) (none at the time of writing)
  - [PR metadata](data/pr.json)
  - PR [conversation comments](data/pr-comments.json), [review comments](data/pr-review-comments.json) and [reviews](data/pr-reviews.json)
  - [history of rate-limit commits on `main`](data/rate-limit-commit-history.txt)
- All times are UTC.

## 1. Timeline

| When (UTC)       | Event                                                                                                                                                                                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-04-29       | [PR #1727](https://github.com/link-assistant/hive-mind/pull/1727) (issue #1726) wraps every `$` entry point with `wrapDollarWithGhRetry`. The wait formula is `reset + 10 min buffer + 0–5 min jitter`. Adds the `gh-rate-limit/no-direct-gh-exec` lint rule. See [case study #1726](../issue-1726/README.md). |
| 2026-05-05       | Transient 5xx and network errors are retried at every `gh` exec site.                                                                                                                                                                                                                                          |
| 2026-08-22       | Issue #2168 adds the `gh-rate-limit/no-unretried-git-network` rule for `git` network commands.                                                                                                                                                                                                                 |
| 2026-10-20       | Issue #3552 adds one shared retry loop (`retryGitHubOperation`) that also retries _resolved_ command-stream failures. A checker enforces it for shell scripts and workflow `run:` blocks. See [case study #3552](../issue-3552/README.md).                                                                     |
| 2026-11-29 15:27 | Issue #4193 is opened: with the quota spent, `/solve` and its aliases give no answer in Telegram.                                                                                                                                                                                                              |
| 2026-11-29 18:39 | Branch `issue-4193-ff25c7614011` and draft PR #4197 are prepared.                                                                                                                                                                                                                                              |
| 2026-11-29 20:18 | `e3baa146a`: the wait observer, the Telegram status reporter, the GraphQL wording and the `/solve`, `/merge` and `/accept_invites` wiring.                                                                                                                                                                     |
| 2026-11-29 20:29 | `f694f5f86`: `gh` calls stop discarding stderr. Adds the `gh-rate-limit/no-hidden-gh-errors` lint rule.                                                                                                                                                                                                        |
| 2026-11-29 20:33 | `febf1b884`: `/task` (issue creation) and `/organize` show waits in their status message.                                                                                                                                                                                                                      |
| 2026-11-29 20:42 | `2f259fecf`: CI's `detect-changes` freshness gate failed on pins already stale on `main`. This commit refreshes them: link-cli 3.5.2, agent-commander ^0.15.0, and `npm update` of the lockfile.                                                                                                               |
| 2026-11-29 21:08 | `10d95d14e`, `42830b515`: Prettier fixes for the case-study data and for `README.md`, whose table was mis-padded on `main` after 1f9b785da.                                                                                                                                                                    |
| 2026-11-29 21:48 | `a50a4cf5b`, `847291650`: the `test-suites` job showed that `$(QUIET_PROBE)` hid untimed calls from `hive/require-exec-timeout` (see RC3). The rule now reads it.                                                                                                                                              |

### Sequence before the fix, `/solve <issue-url>` with the quota spent

1. `telegram-bot.mjs` receives the command. `detach` runs `handleSolveCommand` in the background.
2. The handler runs its GitHub pre-checks **before it replies**:
   - invitation acceptance
   - URL/entity validation (`gh api repos/...`)
   - repository preflight (no open issues, archived, ...)
   - blocker and duplicate checks
3. The first check gets `403 API rate limit exceeded` (REST) or `GraphQL: API rate limit already exceeded for user ID …`.
4. `ghWithRateLimitRetry`/`retryGitHubOperation` correctly decides to wait. It sleeps `reset + 10 min + jitter`, up to about 75 minutes for a full hourly window, and logs the wait **only to the server log**.
5. The next pre-check can hit the limit again and wait again. The chat still has no message.
6. Two outcomes followed:
   - The REST wording was recognised: the user saw nothing for an hour or more, assumed the bot had dropped the command, and sent it again. That is the duplicate launch the issue describes.
   - The GraphQL wording `rate limit already exceeded` was not recognised (RC1): the check failed on the spot as a generic error, and the command could be rejected with a wrong reason or not started.

## 2. Requirements and how each is met

| #   | Requirement (issue text)                                                                                                                                 | Implementation                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Verification                                                                                                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R1  | Show a reply to `/claude`, `/codex`, `/solve`, … even when the limits are spent.                                                                         | `src/github-rate-limit-wait-observer.lib.mjs` reports every wait of both retry loops to the observers of the current command (`AsyncLocalStorage`). `src/telegram-github-limit-status.lib.mjs` posts a "⏳ Waiting for GitHub API limits to reset" message on the first wait. The message names the target, the operation, the reset, the retry deadline, the attempt, and "no need to send it again". `/solve` and all its aliases run in `runWithGitHubLimitStatus`.  | `tests/github-rate-limit-wait-status-4193.test.mjs`: "the first wait posts a message; resume edits it; the answer replaces it", "runWithGitHubLimitStatus observes the handler…"     |
| R2  | Show the checking status separately, then continue once the limits reset.                                                                                | The wait message is edited to "🔄 GitHub API limits reset — continuing" after the sleep. The command's next answer (starting, queued, rejected) **replaces** that same message through `replyAfterGitHubChecks`, so the chat keeps one message per task. Work handed off afterwards (`executeAndUpdateMessage`, the queue) runs in `runAfterGitHubChecks` and does not post under an answered command.                                                                  | "replyAfterGitHubChecks replaces the wait message; work handed off later is not observed"                                                                                            |
| R3  | Wait for the reset automatically, so the command does not need to be re-sent.                                                                            | The existing retry loops already waited. RC1 (unrecognised GraphQL wording) and RC3 (stderr discarded, so the loop never saw the limit) made some checks fail instead of waiting; both are fixed. The command keeps running after the wait.                                                                                                                                                                                                                             | "GraphQL \"API rate limit already exceeded\" is a rate limit", "a quiet `$` fork probe waits out a rate limit instead of reading it as \"no fork\"" (and the paired root-cause test) |
| R4  | Recheck every place that accesses the GitHub API.                                                                                                        | [Section 4](#4-inventory-of-github-access-points) lists every place. Each Telegram command that makes GitHub calls before or while answering now shows waits: `/solve` and aliases, `/merge`, `/accept_invites`, `/task` (issue creation, `--ci-cd`, `--update-dependencies`), `/organize`. The 29 `gh` sites that discarded stderr were fixed.                                                                                                                         | `tests/test-telegram-task-command.mjs` and `tests/test-telegram-organize-command.mjs` (new wait tests fail before the fix); `npm run lint`                                           |
| R5  | Make sure a CI/CD lint rule exists and that all places respect the limits.                                                                               | Three existing rules: `gh-rate-limit/no-direct-gh-exec` (every `gh` call runs under the retry loop), `gh-rate-limit/no-unretried-git-network`, and the shell/workflow checker `scripts/check-github-retry-shell.mjs`. New: `gh-rate-limit/no-hidden-gh-errors` (`eslint-rules/no-hidden-gh-errors.mjs`) rejects a `gh` command string with `2>/dev/null`, `&>/dev/null`, `>/dev/null 2>&1`, `\|\| echo`, `\|\| true` or `\|\| :`. All run in CI through `npm run lint`. | `tests/test-no-hidden-gh-errors-rule.mjs` (RuleTester, valid and invalid cases); `npm run lint` passes on the whole tree                                                             |
| R6  | Collect data under `docs/case-studies/issue-4193` and write a deep case study (timeline, requirements, root causes, solutions, libraries, online facts). | This document plus [`data/`](data).                                                                                                                                                                                                                                                                                                                                                                                                                                     | —                                                                                                                                                                                    |
| R7  | Add debug output / verbose mode where data is missing.                                                                                                   | With `--verbose`, `configureGitHubRateLimitWaitObserverDebug` logs every wait notification with its observer count and deadline, plus observer failures and timeouts. The reporter logs `[VERBOSE] /github-limit-status: …` for each new, edited, replaced or closed message. The retry loop already logged each wait with its reset, buffer and jitter.                                                                                                                | Visible in `--verbose` bot logs; the debug is off by default                                                                                                                         |
| R8  | Report upstream issues where relevant.                                                                                                                   | See [section 7](#7-upstream). The two relevant `gh` problems already have upstream issues (cli/cli#12812 and cli/cli#3292), so no duplicate was filed.                                                                                                                                                                                                                                                                                                                  | Links below                                                                                                                                                                          |
| R9  | Apply the fix to the entire codebase.                                                                                                                    | Covered by R4 and R5. The lint rule now prevents new stderr-hiding `gh` calls everywhere ESLint runs (`src`, `scripts`, `eslint-rules`, `tests`).                                                                                                                                                                                                                                                                                                                       | `npm run lint`                                                                                                                                                                       |

## 3. Root causes

### RC1: the GraphQL rate-limit wording was not recognised

`isRateLimitError` matched `api rate limit exceeded` and the secondary-limit wordings. It did not match the wording `gh` prints for GraphQL commands (`gh issue list`, `gh pr view`, `gh api graphql`, …):

```
GraphQL: API rate limit already exceeded for user ID 1234567.
```

For GraphQL, GitHub may answer with HTTP 200 plus an error object whose type is `RATE_LIMITED` (or `RATE_LIMIT`, see cli/cli#12812). The REST phrase is therefore missing from the text. Those failures were classified as ordinary errors: no wait, and the command failed or gave a wrong verdict.

**Fix:** `RATE_LIMIT_PATTERNS` (`src/github-rate-limit.lib.mjs`) now includes `rate limit already exceeded` and the `"type":"rate_limited"` forms.

### RC2: the waits were silent, and they happened before the first reply

The retry loops waited correctly, but only logged to the server console. `/solve` ran all its GitHub pre-checks before answering, by design, because the checks decide whether to start, queue or reject. So the first visible answer came after all waits, up to about 75 minutes per wait. The retry layer had no channel to tell the Telegram layer anything.

**Fix:** a decoupled observer channel (`AsyncLocalStorage`, so concurrent commands each see only their own waits). Both loops call `sleepThroughGitHubRateLimitWait`, which reports `waiting` and `resumed`. A notification can never throw and is capped at `OBSERVER_TIMEOUT_MS` (15 s), so reporting never changes the GitHub operation's behaviour. The Telegram reporter turns the events into one message that the final answer replaces.

### RC3: `gh` calls discarded the text the retry loop needs

The retry loops recognise a spent quota by reading the failure text (`isRateLimitError` reads message, stderr, stdout and cause). Twenty-nine `gh` command strings threw that text away:

- `gh repo view … 2>/dev/null`
- `gh api /user/repository_invitations --paginate 2>/dev/null || echo "[]"`
- `… --silent 2>/dev/null || echo not-protected`

A rate-limited call then looked like "no fork", "no invitations", "label missing" or "branch not protected". Nothing waited, and the caller acted on a wrong answer: it created a duplicate fork, skipped invitations, or reported an unprotected branch. `tests/github-rate-limit-wait-status-4193.test.mjs` keeps a paired test: with `2>/dev/null` the rate limit becomes a silent "no fork", and with `$(QUIET_PROBE)` the same reply is waited out. `experiments/issue-4193-quiet-probe-stderr.mjs` shows that `QUIET_PROBE` keeps stderr out of the log yet still captures it.

**Fix:** every such site now either uses `$(QUIET_PROBE)` / `quietProbe($)` or `exec` (both capture stderr) and checks the exit code in JavaScript. The new lint rule keeps it that way.

**Side finding (from CI):**

- `hive/require-exec-timeout` accepts any options object passed as a variable, because it cannot read it.
- `$(QUIET_PROBE)` passes such a variable, so the rule never saw those calls. Replacing `2>/dev/null` with `$(QUIET_PROBE)` made 12 untimed `gh` calls disappear from the rule's counts, and the exact-baseline test (`tests/lint-enforcement-3278.test.mjs`) failed.
- The same blind spot already hid the `$(QUIET_PROBE)` calls on `main`. One of them, the branch listing in `github-entity-validation.lib.mjs`, sits next to probes that #3278 had already bounded.
- `QUIET_PROBE` is a frozen constant without a `signal`, so the rule now reads it as "no timeout". The baselines record the true counts.
- The branch listing now uses `GH_QUERY_TIMEOUT_MS` like its neighbours. A timeout bounds each attempt; the rate-limit waits happen between attempts, so the timeout never cuts them short.
- `experiments/issue-4193-quiet-probe-signal.mjs` shows `{ ...QUIET_PROBE, signal }` still captures output and ends a stalled command.

### RC4: commands with their own status message did not show the wait

`/merge`, `/accept_invites`, `/task` (issue creation) and `/organize` post "Initializing… / Fetching… / Creating… / Organizing…" first and then call GitHub. A wait there left that text on screen with no explanation.

**Fix:** these commands use the reporter's `existingMessage` mode, which writes the wait and the resume into their status message. The command's own result then replaces it as before.

## 4. Inventory of GitHub access points

| Area                                                                                                                                    | How GitHub is reached                                                     | Rate-limit handling after this PR                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/solve`, `/do`, `/continue`, `/claude`, `/codex`, `/opencode`, `/agent`, `/qwen`, `/gemini`, `/after`, `/enqueue` (`telegram-bot.mjs`) | pre-checks via `ghWithRateLimitRetry` / wrapped `$`                       | Waits shown in a message that the answer replaces (`runWithGitHubLimitStatus`, `replyAfterGitHubChecks`)                                                                                                                                                                                  |
| `/merge` (`telegram-merge-command.lib.mjs`)                                                                                             | permission and label checks, `processor.initialize()`                     | Waits shown in the "Initializing merge queue" message; the queue's own progress then takes it over                                                                                                                                                                                        |
| `/accept_invites` (`telegram-accept-invitations.lib.mjs`)                                                                               | invitation list and accept calls                                          | Waits shown in the "Fetching invitations" message                                                                                                                                                                                                                                         |
| `/task <repo> <text>`, `--ci-cd`, `--update-dependencies` (`telegram-task-command.lib.mjs`)                                             | `gh issue create` and search                                              | Waits shown in the "Creating GitHub issue" message                                                                                                                                                                                                                                        |
| `/organize` (`telegram-organize-command.lib.mjs`)                                                                                       | issue listing and editing in-process                                      | Waits shown in the "Organizing…" message                                                                                                                                                                                                                                                  |
| `/fix`, `/split` / `/task <issue-url>`, `/hive`, `/stop`, `/log`, `/limits`                                                             | no GitHub call before the first reply; the work runs in a spawned session | The first reply comes immediately. Waits inside the session are retried by the same loops and logged to the session log. `/limits` uses `gh api rate_limit`, which does not count against the primary limit (GitHub docs)                                                                 |
| Queue admission (`telegram-solve-queue`)                                                                                                | GitHub usage snapshot                                                     | Already shown in the queued message's waiting reason (issue #4190 thresholds)                                                                                                                                                                                                             |
| `solve`/`hive` CLI and libraries (`src/solve.*.lib.mjs`, `src/github*.lib.mjs`, …)                                                      | wrapped `$`, `exec`, `ghRetry`/`ghCmdRetry`, `ghWithRateLimitRetry`       | Enforced by `no-direct-gh-exec`; stderr no longer hidden (RC3); enforced by `no-hidden-gh-errors`                                                                                                                                                                                         |
| Shell scripts and workflow `run:` blocks                                                                                                | `node scripts/github-retry.mjs gh …`                                      | Enforced by `scripts/check-github-retry-shell.mjs`. The retry CLI reads `gh`'s stderr itself, so a redirect outside it hides nothing. The only direct shell use left, `gh auth status \|\| echo …` in `docker-restore-auth.sh`, is a local startup diagnostic and not a GitHub operation. |
| `experiments/`, `examples/`, `docs/`                                                                                                    | one-off probes and archived logs                                          | Excluded from lint by design                                                                                                                                                                                                                                                              |

## 5. Solutions considered

| Option                                                                                                                         | Verdict                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Reply "checking…" immediately to every command, then edit it                                                                | Doubles Telegram traffic for the common case (no wait) and changes every existing reply flow and test. Rejected: the issue asks for a status _when_ a check has to wait.                                                    |
| B. Check `gh api rate_limit` before the pre-checks and refuse or queue when empty                                              | Misses secondary limits and per-resource buckets, races with other processes using the same token, and costs one more request per command. Rejected as the primary mechanism; queue admission already uses usage snapshots. |
| C. **Report the waits the retry loop already makes, scoped per command, and let the answer replace the wait message** (chosen) | No extra API calls. Uses the exact reset time GitHub returned. Works for every current and future GitHub call under the command. Keeps one message per task.                                                                |
| D. Replace `gh` with Octokit plus `@octokit/plugin-throttling`                                                                 | A large migration of hundreds of call sites. The repository's retry loop already implements the same policy (see section 6). Not justified by this issue.                                                                   |

## 6. Existing libraries and prior art

- **[@octokit/plugin-throttling](https://github.com/octokit/plugin-throttling.js)** implements GitHub's recommended throttling. `onRateLimit(retryAfter, options, octokit, retryCount)` and `onSecondaryRateLimit(retryAfter, options, octokit)` are called on a spent quota, and returning `true` retries after `retryAfter` seconds. The callback is the same hook this PR adds for `gh`, so a future Octokit migration could plug the Telegram reporter into `onRateLimit`.
- **[@octokit/plugin-retry](https://github.com/octokit/plugin-retry.js)** retries server errors. It is complementary and does not handle rate limits.
- **`gh` itself** does not throttle or wait. [cli/cli#3292](https://github.com/cli/cli/issues/3292) ("Does the CLI honor response headers for throttling and ratelimits?", open since 2021) asks for exactly that, which is why the repository has its own loop.
- **Telegram side**: grammY's [auto-retry](https://grammy.dev/plugins/auto-retry) and [throttler](https://grammy.dev/plugins/transformer-throttler) handle Telegram's own 429s, the counterpart already covered here by `safeReply` / `withTelegramRequestPriority` (issue #2571).

## 7. Upstream

| Upstream problem                                                                                                                                                                                                                                                                                                                                                       | Status                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gh` has no built-in wait for rate limits.                                                                                                                                                                                                                                                                                                                             | Already reported: [cli/cli#3292](https://github.com/cli/cli/issues/3292). Worked around by the shared retry loop.                                                                                                                                                                                                                                                              |
| `gh` (go-gh's HTTP cache) can cache a GraphQL rate-limit **error response** for up to 24 h. After the real reset, cached commands such as `gh issue list` and `gh pr merge` keep failing with `GraphQL: API rate limit already exceeded…` while `gh api rate_limit` shows quota left. A comment there shows the cached body as `{"errors":[{"type":"RATE_LIMIT",…}]}`. | Already reported, with a proposed fix: [cli/cli#12812](https://github.com/cli/cli/issues/12812), [cli/go-gh#216](https://github.com/cli/go-gh/pull/216). Effect here: a retry after the reset can see the same stale error, and the loop gives up after its attempt budget. Workaround: clear `~/.cache/gh`, or use `gh api graphql`, which is not cached. No duplicate filed. |

No issue in another repository was found that this PR needs to file: both relevant `gh` behaviours are already tracked upstream.

## 8. Facts from GitHub's documentation

- **REST primary limit:** "5,000 requests per hour" for a user token. A spent quota returns `403` or `429` with `x-ratelimit-remaining: 0`, and "You should not retry your request until after the time specified by the `x-ratelimit-reset` header". [REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)
- **REST secondary limits:**
  - Honour `retry-after` when present.
  - Otherwise, if `x-ratelimit-remaining` is 0, wait until `x-ratelimit-reset`.
  - Otherwise "wait for at least one minute", with exponential backoff if failures continue.
  - Calling `/rate_limit` "does not count against your primary rate limit, but it can count against your secondary rate limit".
- **GraphQL:**
  - "5,000 points per hour per user".
  - When exceeded, the response status "will still be `200`" with an error message and `x-ratelimit-remaining: 0`.
  - `rateLimit { limit remaining used resetAt cost }` and the `x-ratelimit-*` headers report the state; `x-ratelimit-resource` is `graphql`.
  - [GraphQL rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)
- **Field reports of the GraphQL wording:** `API rate limit already exceeded for user ID …` appears in [community discussion #184351](https://github.com/orgs/community/discussions/184351) and in cli/cli#12812.

The retry loop's `reset + 10 min + random(0–5 min)` wait follows the "do not retry before reset" guidance. The buffer protects against clock skew and other processes sharing the token, and the jitter spreads out parallel sessions.

## 9. How to reproduce and verify

```bash
# Unit and integration tests for this issue (all offline; waits are shortened by the tests):
node tests/github-rate-limit-wait-status-4193.test.mjs
node tests/test-no-hidden-gh-errors-rule.mjs
node tests/test-telegram-task-command.mjs
node tests/test-telegram-organize-command.mjs

# Lint, including the new rule and the shell checker:
npm run lint

# QUIET_PROBE captures stderr without printing it:
node experiments/issue-4193-quiet-probe-stderr.mjs
```

The new `/task` and `/organize` tests, and the paired fork-probe tests, fail on the code before this PR and pass after it.

To see the behaviour in a live bot:

1. Run it with `--verbose`.
2. Spend the token's quota, for example with a loop of `gh api user`.
3. Send `/solve <issue-url>`.

The chat shows the "⏳ Waiting for GitHub API limits to reset" message with the reset and retry times. The message changes to "🔄 … continuing" after the reset and is then replaced by the normal "starting"/"queued" answer. The log shows `[VERBOSE] GitHub rate-limit wait …` and `[VERBOSE] /github-limit-status: …` lines.
