# Task control and continuation audit

The [original report](https://github.com/link-assistant/hive-mind/issues/4439) covers 1–24 and its follow-up adds 25–31. The [review request](https://github.com/link-assistant/hive-mind/pull/4440#issuecomment-8058822529) asks for another check of all requirements. The earlier PR used provider and chat fixtures.

At d1fb24743 on Linux the isolated Node test run passed 101 tests with no skips. The runner counts a standalone script as one test. Test names below are relative to `tests/` and omit `.mjs` or `.test.mjs`. Each row records the evidence at that revision. The two earlier red runs are identified below.

| # | Implementation and check | Outcome and limits |
|---|---|---|
|1|telegram-start-stop-command, task-target. test-issue-524-stop-uuid, test-issue-1780-stop-by-url, test-issue-1871-stop-running-session-by-url|Passed UUID, queue and running URL cases.|
|2|Telegram dispatcher and manager targets. issue-4452-operations, issue-4439-task-control|Ambiguous chat commands require an ID. Manager commands enumerate all matches.|
|3|pause, stop-request, stop-watch. issue-2530-pause-resume, issue-4439-task-control|Reproduced two failures on be85b7152. At d1fb24743 a failed save warns of lost intent on restart. The monitor acknowledges only the claimed request. A newer force request survives. Unwritable storage cannot guarantee persistence.|
|4|pause. issue-2530-pause-resume|A refused stop followed by failed inspection clears both identity fields and delivery time.|
|5|failure-signature. issue-4439-task-control|An executing task with stale intent is distinct from a confirmed stopped task.|
|6|Telegram solve queue and isolation callback. issue-4193-admission, issue-4439-task-control, issue-4452-operations|Shared capacity blocks both repository commands. Alias acknowledgements and independent operation keys passed.|
|7|Manager task control and targets. issue-4439-task-control|Real manager subprocesses with a simulated launcher selected repository, issue and PR URLs. JSON report, pending state and timeout forwarding passed.|
|8|Telegram dispatcher and session events. test-issue-524-stop-uuid, issue-2530-pause-resume|The expected missing-session diagnostic included lookup outcome and target. Production logging and every credential format remain unverified.|
|9|Isolation stop, pause and fast monitor. issue-2530-pause-resume|A real child ignoring TERM was escalated. The concurrent monitor test now verifies one delivery callback. No live Telegram latency measurement.|
|10|Gate, cancellation and mandatory blocking lint. issue-4439-task-control and scripts/check-bot-blocking|Gate and polling cancellation passed. The static check reached 530 bot modules. Exhaustive review outside those paths remains open.|
|11|Tests in rows 1–10|Passed the exercised launch, stop, queue, escalation and manager controls. The Docker and chat layers used fixtures.|
|12|open-for-issue, records and commands. issue-4439-discovery|Twelve failures on 88be48801 included hidden open PRs and global IDs substituted for local IDs. be85b7152 validates before normalization. Three adapter dispatch paths passed with synthetic HTTP records.|
|13|issue-branch and solve/auto-continue. solve-auto-continue-detection-1895|Exact, suffix, eight and twelve hex, case and numeric boundaries passed.|
|14|open-for-issue and creation guard. solve-auto-continue-detection-1895, issue-4439-discovery|Lowest number selected. Closed and merged results allow creation. Contradictory duplicate rows block it.|
|15|solve/auto-continue. solve-auto-continue-active-pr-4071|Young and old placeholders and removed placeholders reuse an open PR.|
|16|Auto-continue and issue discovery. solve-auto-continue-detection-1895|Replayed the 217 to 218 decision. No live issue or duplicate PR was created. Repeated provider mutations remain unverified.|
|17|Tests in rows 12–16|Passed with missing records, unrelated heads, alternate bases and deterministic multiple candidates.|
|18|codex-state/limit-recovery. issue-4439-codex-recovery|Login and quota recovery without a changed file both woke waiting work in fixtures.|
|19|Shared wait verification. issue-4439-codex-recovery|Several waiters consumed one wake each. Blocked or changing credentials consumed none.|
|20|Persistent wait records. issue-4439-codex-recovery|Restored a days-long wait and exercised reset fallback.|
|21|codex-state/daemon. issue-4439-codex-recovery|Sanitized provider and login diagnostics passed on synthetic inputs.|
|22|codex-state/shared and operator. issue-4439-codex-recovery|Filesystem logout, revoked canonical target and new login passed.|
|23|Daemon revocation diagnosis. issue-4439-codex-recovery|Independent verification kept fresh storage and distinguished revoked OAuth.|
|24|Tests in rows 18–23|Passed with isolated files. Actual subscription changes, Docker binds and host daemon state still require deployment evidence.|
|25|recovery/run-changes. issue-4439-run-evidence|A separate Node process inherited parent evidence. Interrupted work retained positive evidence and uncertainty.|
|26|comments/session-changes. session-changes-3211|PR body, title, readiness and repository changes counted. Solver cleanup alone did not count.|
|27|Session verdict and Telegram queue. session-no-changes-outcome-3215, solve-no-changes-exit-code-3215|Verified exit 5 interpretation and queue warning separately from the process-boundary test.|
|28|Tests in rows 25–27|Passed parent-only, child-only, unreadable, no-op and restart cases. One real end-to-end chat and hosting receipt remains unverified.|
|29|live-pr-link, telegram-ui-messages. issue-4439-telegram-links|Positive evidence persisted both links above options. Missing evidence did not invent one.|
|30|issue-4439-telegram-links, issue-4452-links|Same and cross-repository links, queue, status, completion and ambiguous references passed with fixtures.|
|31|prompt-text and pr-image-link-repair. test-fork-screenshot-url-1561, test-pr-image-link-repair-2239|Head selection, host adaptation and guarded repairs passed. No public screenshot was uploaded.|
