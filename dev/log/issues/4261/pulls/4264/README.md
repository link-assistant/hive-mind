# OOM-killed solve run, recovery, `/stop` and `hive-manager` reporting (issue #4261)

A `solve` run for [TopHunter-AI/thai#1135](https://github.com/TopHunter-AI/thai/issues/1135) was SIGKILLed inside a 2.9 GB Docker container on `@link-assistant/hive-mind@2.52.0` with `start-command@0.46.0`. One failure led to a chain of others:

- a wrong failure reason and a self-contradictory OOM diagnosis;
- an in-place resume that announced `docker start` but ran a snapshot, then failed;
- work pushed to a side branch;
- a failed placeholder PR marked ready;
- a duplicate PR, with Telegram and the monitor still pinned to the old one;
- slow and inaccurate `/stop` notices;
- `hive-manager` reports and cleanup that misread the tasks.

This folder holds the collected data, the root causes, the requirement-by-requirement solution, the upstream reports and the evidence.

[Issue #4261](https://github.com/link-assistant/hive-mind/issues/4261) · [PR #4264](https://github.com/link-assistant/hive-mind/pull/4264) · related [#4252](https://github.com/link-assistant/hive-mind/issues/4252), [#4219](https://github.com/link-assistant/hive-mind/issues/4219), [#3434](https://github.com/link-assistant/hive-mind/issues/3434)

## Collected data

| Path | Contents |
| --- | --- |
| `github/issue.json`, `github/issue-comments.json` | The issue (all 12 sections) and its comments. The comments include two `hive-manager` incident reports: they file `a2917610`, which the operator stopped, as "Memory exhaustion", which is the Section 10 false positive. They also include the maintainer's request for upstream reports and this case study. |
| `github/pull-*.json` | Conversation comments, inline comments and reviews of PR #4264. |
| `thai/pr-1137*.json`, `thai/pr-1138*.json`, `thai/issue-1135-comments.json` | The original PR #1137, which was marked ready while empty and received every notice, and the duplicate PR #1138, which received the real commits and no notice. Each comes with its comments and timeline. Commit-author email addresses are redacted. |
| `upstream/start-issue-27{7,8,9}.json` | The three issues reported to `link-foundation/start`. |
| `../../../../experiments/issue-4261-*.{mjs,cjs}` | Replays. `issue-4261-kill-cause-from-log.mjs` replays the kill-cause diagnosis on a log shaped like the real one. `issue-4261-stop-report-real-log.mjs` replays the `/stop` report. `issue-4261-start-command-stop-reason.cjs` is the start-command `exitReason` / `Reason:` repro. `issue-4252-start-command-resume-plan.cjs` is the resume-plan repro. |

## Timeline (UTC, 2026-12-09)

| Time | Event | Problem |
| --- | --- | --- |
| 14:34:41 | Session `1ddc572a` / execution `667779fa` starts `solve … --tool claude --isolation docker` in a 2.9 GB container. | |
| 14:36:41 | Draft PR #1137 opens with the `.gitkeep` placeholder commit. | |
| 14:45:29 | A `tsc` run inside a Claude `Bash` call aborts on its V8 heap (`exit 134`). The abort is quoted in a JSON `tool_result` with `is_error: false`, and Claude continues. | §2: this quote is later blamed for the death |
| 14:48–15:06 | The container cgroup hits its limit (`oom=26`, `oom_kill=5`). Claude is SIGKILLed (137). `solve` catches it and exits 1. | §1, §2 |
| 15:06:53 | Uncommitted work is pushed to `recovery/issue-1135-…`. PR #1137 stays at the placeholder commit. | §4 (#4252) |
| 15:07:59 | The failure comment quotes Claude's last progress sentence as the "error". | §1 |
| 15:08:00 | The run-end hook marks the failed, empty PR #1137 ready, which triggers an automated review. | §5 (#3434) |
| 15:08:50 | The monitor announces "docker start: no snapshot needed". `$ --resume` picks `docker-snapshot` and fails with `ENOENT statfs /var/lib/docker`. | §3 |
| 15:09:08 | Fallback to a fresh container (`93b8d1fd` / `a2917610`). Auto-continue skips PR #1137 (`age 0h < 24h`) and opens PR #1138, while the monitor and Telegram stay on PR #1137. | §6 (#4219) |
| 15:10:08 | "Intermediate working-session log" says "Now working session is ended" while recovery runs. The OOM notice contradicts itself. | §7, §2 |
| 15:15:09 | The recovery heartbeat overwrites the Telegram completion message and drops the kill cause. | §7 |
| 15:24:39 | A child `eslint` is OOM-killed in `93b8d1fd`. `oomEventObservedAt` is latched. | §12 |
| 18:00:14 | Operator `/stop`. `docker stop -t 10` sends SIGTERM. `lefthook` pre-commit runs during the interrupt-time auto-commit. | §9, §12 |
| 18:00:25 | SIGKILL after 10 s, exit 137. start-command reports `signal (SIGKILL; cause unknown)` and `Reason: exitCode=137 oomKilled=true`. | §9, §12, upstream |
| 18:01:12 | The monitor notices 46 s after exit and logs `attemptRecovery: true` for a `/stop`. | §9 |
| 18:01:13–18:05:10 | The bot sanitizes and uploads a 9.4 MB log in-process (RSS 582 MB). Only then does it edit Telegram, with a stale `Updated:` and the PR #1137 link. The PR comment says "Detected at: 15:24:39" and "killed session". | §9, §12 |
| 18:08–19:18 | `hive-manager tasks report` files both executions as "Memory exhaustion". `--collect` prints invalid JSON. `cleanup-dry-run` calls live tasks stale. | §10, §11 |

## Root causes, solutions and evidence

Each row is one requirement from the issue. Section 4 was delivered on `main` by PR #4263 (issue #4252), which this branch merged. The rest is implemented here.

| # | Requirement | Root cause | Solution in this PR | Tests |
| --- | --- | --- | --- | --- |
| 1 | No assistant prose as the failure reason after a signal kill; also check opencode, qwen and gemini. | `buildToolErrorMessage` returned `lastMessage`, which was ordinary assistant text, whenever it "looked meaningful". | Stream facts mark assistant prose. For signal exits (137, 134, 143, …) the message names the signal, unless the text is a known error event or stderr. The same rule is applied in the `claude`, `opencode`, `qwen` and `gemini` libs (`src/lib.mjs`). | `issue-4261-signal-kill-error-reason.test.mjs` (6) |
| 2 | No V8-heap verdict taken from a quoted `tool_result`. Container OOM evidence must win. Report the phase of the kill. | `findFatalMemoryMarker` matched the first occurrence in the window, including JSON-escaped tool output, and quoted the wrong line. `describeKillCause` ignored task cgroup counters and `oomKilled` when `solve` exited 1. | The marker scan runs from the end, skips JSON-quoted tool output and quotes the matched sub-line (`child-exit.lib.mjs`). A child SIGKILL under a `solve` exit 1 counts as the kill at exit. The cgroup counters and `State.OOMKilled` count as container OOM evidence. A runtime abort is never called "invisible" next to OOM kills. The phase window is reported (`session-kill-diagnostics.lib.mjs`). | `issue-4261-oom-diagnosis.test.mjs` (6) |
| 3 | Don't announce `docker start` unless it will be used; work around the start-command env gate and ENOENT. | start-command ≤ 0.46.0 uses `docker-start` only when the stored env is empty, and every Hive Mind launch passes `-e`. The snapshot preflight calls `statfs` on the daemon's `DockerRootDir` from the client. | `startCommandWillDockerStart()` predicts the mode. A handoff container goes through the snapshot queue and the disk guard and is announced as a snapshot. If the mode reported by `$ --resume` differs, a warning is logged. Reported upstream as [link-foundation/start#277](https://github.com/link-foundation/start/issues/277). | `issue-4261-in-place-resume-mode.test.mjs` (3) |
| 4 | Commit failure work to the PR branch, not `recovery/<branch>`. | See #4252. | Delivered by PR #4263 on `main`: direct commit to the PR branch, `recovery/<branch>` only as a fallback or opt-in, and `resumablePullRequestUrl` for kill recovery. Merged into this branch. | `failure-auto-commit-direct-to-pr-branch-4252.test.mjs`, `issue-4261-recovery-pr-continuity.test.mjs` |
| 5 | A failed placeholder PR must stay a draft at run end. | `restoreDeliberateDraftsAtRunEnd` skipped some draft kinds, but not `failure`. | A failure draft stays a draft when this run created the PR, when its earlier state is unknown, or when its title or body is still the `[WIP]` placeholder. Only a written PR that was ready before the run is restored (#2312 is unchanged). See `pr-draft-state.lib.mjs` and `pr-placeholder.lib.mjs`. | `issue-4261-failed-run-draft.test.mjs` (3) |
| 6 | Recovery continues the same PR (#4219). The monitor and Telegram follow the PR actually used. A fresh fallback drops stale state. | The recovery command handed the issue URL to auto-continue. Auto-continue skipped young placeholder PRs even when their session was dead. `livePullRequest` was copied and never rescanned. | The recovery of an issue session that opened a PR runs `solve <pr-url> --resume`. Auto-continue reads the latest session comment, so a placeholder PR whose session was killed or ended is continued (`solve.auto-continue.dead-session.lib.mjs`). The live-PR scan keeps running during recovery and follows the latest `PR URL:` line, replacing the pinned line. A fresh fallback resets the scan offset, `launchedAt` and `containerSeenAt`. PR URL resolution moved to `session-monitor.pr-url.lib.mjs`. | `issue-4261-recovery-pr-continuity.test.mjs` (10), `solve-auto-continue-active-pr-4071.test.mjs` |
| 7 | Accurate PR comments and Telegram lifecycle. | The intermediate log was attached without `monitoringContinues`. The pre-launch lifecycle event named the dead session as "Recovery session". The heartbeat overwrote the kill report. | The intermediate log of a recovered session keeps the "monitoring continues" footer. Pre-launch events say "Previous session". The recovery heartbeat carries "Previous session ended: …". | `issue-4261-recovery-pr-continuity.test.mjs`, `issue-4261-stop-reporting.test.mjs` |
| 8 | No EACCES noise from the agentic CLI freshness check. | The state directory under `$HOME` is read-only in task containers. | EACCES or EROFS on the state directory is reported as a quiet skip with its reason. Other errors are still reported (`agentic-cli-freshness.lib.mjs`). | `issue-4261-cli-freshness-unwritable-state.test.mjs` (2) |
| 9 | Prompt `/stop`, no `attemptRecovery: true`, no in-process multi-MB upload, accurate `/stop` comments. | A single inspect while the grace period was still running. The recovery decision ignored `stopRequestedByUser`. The kill notice used `oomEventObservedAt` as "Detected at". The upload was in-process and was awaited before Telegram. | `followUpStoppedDockerTask` waits for the container to exit and finalizes once (`session-pause.lib.mjs`). The decision event respects `/stop`. Telegram is edited first. The PR log upload runs in a bounded child process (`attach-log-process*.mjs`; `HIVE_MIND_ATTACH_LOG_CHILD=0` restores in-process upload). The `/stop` notice shows "Stop requested at", and its log comment is titled as a stop. | `issue-4261-stop-reporting.test.mjs` (11) |
| 10 | `hive-manager tasks report`: no stop counted as OOM failure, valid `--collect` JSON, signatures for Claude, agent and cgroup OOM, stream-json turns, richer incident bodies. | Sticky `oomKilled` and `exit > 0` were taken as failure. The stdout sanitizer treated `false` env values as secrets. The classifier only knew `codex-oom`. Evidence parsing was plain text only. The incident template was thin. | Stops are detected from `stopRequestedAt`, from `sessions.json` `stopRequestedByUser` and from the log, and counted separately. Booleans, nulls and numbers never become known secrets (`sensitive-data-sanitizer.lib.mjs`). There are new `claude-oom`, `agent-oom` and `container-oom` signatures. Claude stream-json turns and repeated messages are counted. Incident bodies carry the exit reason, cgroup memory, exit evidence, tool, recovery chain, evidence counts and the child exit code. | `issue-4261-hive-manager-report.test.mjs` (7) |
| 11 | Cleanup: PID-namespace awareness, Docker permission errors, retained containers, `hive-cleanup` defaults and log path. | Stale detection trusted PIDs from another PID namespace. Socket errors became "(none detected)". The log was written into the installed package. | The host and PID namespace are recorded per task (`task-owner-namespace.lib.mjs`). A foreign PID is "unknown", and Docker state and log activity decide instead. Docker socket access is probed first, with a docker-group or sudo hint. `--discard-retained` removes a retained container without a tarball. `hive-cleanup` reports permission errors, lists the failed containers it kept and the flag that removes them, and writes its log to `~/.hive-mind/logs`, falling back to the OS temp directory. | `issue-4261-hive-manager-cleanup.test.mjs` (16) |
| 12 | Telegram before upload with a fresh `Updated:`, a warning when SIGKILL cut the auto-commit, SIGTERM/SIGKILL wording instead of CTRL+C, latched OOM shown with its time, real heartbeats, the right PR link. | See §9. There was no detection of an auto-commit cut off mid-hook. `executing` was emitted once. | `findInterruptedAutoCommit` warns that the edits exist only in the stopped container. `describeStopSignals` says "SIGTERM, then SIGKILL after the grace period". A sticky OOM is labelled "first observed at …, before the stop". `solve` re-marks `executing` every 5 minutes with a resource snapshot (`solve-progress.lib.mjs`). A single marker is no longer called a heartbeat. The lifecycle block is built right before the Telegram edit. The PR link follows the PR actually used (§6). Upstream: [link-foundation/start#278](https://github.com/link-foundation/start/issues/278), [#279](https://github.com/link-foundation/start/issues/279). | `issue-4261-stop-reporting.test.mjs`, `issue-4261-oom-diagnosis.test.mjs` |

### Decisions and remaining limits

- **`hive-cleanup --docker-isolation` default stays `succeeded`.** Failed, OOM-killed and stopped containers are incident evidence, and the start-command resume store may be unreadable from the host, so removing them by default would destroy the data §10 needs. Instead, `hive-cleanup` lists what it left behind and prints `--docker-isolation=all`. For a single task, `hive-manager tasks cleanup <uuid> --discard-retained` removes the container after it has been reported.
- **The start-command workarounds are version-gated by behavior, not by number.** `startCommandWillDockerStart` reads the same inputs start-command uses. Once link-foundation/start#277 is released, the prediction changes to `docker-start` without a code change here, and the mismatch warning shows any disagreement. The `cause unknown` and sticky `Reason:` texts (#278, #279) come from start-command's own output. Until those are fixed, Hive Mind explains them in its diagnostics rather than rewriting them.
- **SIGKILL during a pre-commit hook cannot be prevented from inside the container.** The 10 s grace period belongs to `docker stop`. The fix makes the loss visible: the warning names the stopped container that holds the edits, and the resume command keeps it reachable.

## External facts checked

- `docker stop` sends the stop signal (SIGTERM by default), then SIGKILL after the timeout, which defaults to 10 s for Linux containers ([Docker docs: `docker container stop`](https://docs.docker.com/reference/cli/docker/container/stop/)). Treating `/stop` as CTRL+C (SIGINT) was wrong.
- Docker's `State.OOMKilled` is sticky and container-wide. It turns true when *any* process in the container, including an exec, is OOM-killed, whether or not that kill ended the container. Moby commit [`57d2d6e`](https://github.com/moby/moby/commit/57d2d6ef621cc126ca904e8fc98fbacbd345790a) in [moby/moby#43564](https://github.com/moby/moby/pull/43564) documents this and changes it to "since the most recent start". That is why a child OOM at 15:24 still showed at the 18:00 `/stop`.
- cgroup v2 `memory.events` `oom_kill` counts processes in the cgroup *and its subtree* killed by any OOM killer, and `oom_group_kill` counts whole-group kills ([kernel docs: Control Group v2](https://docs.kernel.org/admin-guide/cgroup-v2.html), [patch](https://lore.kernel.org/lkml/Ya4qAWzz6Ozq07Sl@cmpxchg.org/T/)). A non-zero `oom_kill` therefore proves that some process was killed, not that the main process was. This matches start-command's `exitEvidence.mainOom` gate, which hive-mind now respects.
- PIDs are only meaningful inside their PID namespace ([pid_namespaces(7)](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html)). A wrapper PID recorded by the bot's container cannot be probed from the host, which is the root cause of §11.1.
- Offloading the upload uses Node's [`child_process`](https://nodejs.org/api/child_process.html). The bounded child keeps the bot's heap flat. A worker thread would share the process RSS limit, so it was not used.

## Upstream reports (link-foundation/start)

- [#277](https://github.com/link-foundation/start/issues/277): Docker `--resume` picks `docker-snapshot` whenever the record has `--env`, and the snapshot disk preflight then fails with `ENOENT statfs DockerRootDir` from a containerized or remote client (§3).
- [#278](https://github.com/link-foundation/start/issues/278): an operator `--stop` that escalates to SIGKILL is reported as `signal (SIGKILL; cause unknown)`, although `stopRequestedAt` is recorded (§9, §12).
- [#279](https://github.com/link-foundation/start/issues/279): the kept-container footer `Reason: exitCode=137 oomKilled=true` blames a sticky container-wide `OOMKilled` flag that exit evidence did not attribute to the exit (§12).

Each issue includes a Docker-free reproduction against `start-command@0.46.0`. The workarounds above stay in place until a fixed release is adopted.
