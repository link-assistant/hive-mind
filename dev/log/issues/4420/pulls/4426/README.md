# Closed issues and completed solve runs

[Issue 4420](https://github.com/link-assistant/hive-mind/issues/4420) and its [policy clarification](https://github.com/link-assistant/hive-mind/issues/4420#issuecomment-7935320286) concern two follow-up pull requests in link-foundation/ui. Both used solve 2.60.7 with Codex, high reasoning, automatic merging and log attachment. All times below are UTC on 2026-12-20.

| Event | [4403](https://github.com/link-assistant/hive-mind/issues/4403) | [4402](https://github.com/link-assistant/hive-mind/issues/4402) |
| --- | --- | --- |
| Source issue created | [336](https://github.com/link-foundation/ui/issues/336) 01:23:59 | [337](https://github.com/link-foundation/ui/issues/337) 01:28:21 |
| Closed as completed | 05:31:49 after [338](https://github.com/link-foundation/ui/pull/338) | 04:21:52 after [339](https://github.com/link-foundation/ui/pull/339) |
| Manager started attempt 1 | 08:36:01.751 | 08:41:31.279 |
| Follow-up opened | [340](https://github.com/link-foundation/ui/pull/340) 08:36:58 | [341](https://github.com/link-foundation/ui/pull/341) 08:44:29 |
| Last successful head check | 09:07:55 (34 passed, 32 skipped) | 09:15:47 (52 passed, 26 skipped) |
| Ready for review | 09:09:10 | 09:16:09 |
| Summary / log posted | 09:24:44 / 09:25:09 | 09:31:43 / 09:32:11 |
| Sole blocker reported | [09:27:55](https://github.com/link-foundation/ui/pull/340#issuecomment-7884209845) | [09:34:56](https://github.com/link-foundation/ui/pull/341#issuecomment-7884302454) |
| Manager recorded exit 1 | 09:27:56.845 | 09:34:57.990 |
| PR later merged | 18:01:11 | 18:00:55 |

The issue records give the close times. The timeline event for 337 is one second later. Neither timeline contains a reopen between closure and the follow-up. The work added trusted publishing documentation and a consumer bundling regression respectively. Both PRs retained the closing keyword, and GitHub recognizes both links (github-links.json). Neither task recorded a restart, retry or OOM kill. In particular, 4403 reached its memory limit without a recorded OOM event.

## What failed

1. A previously completed issue can receive a new solve request. This is valid for follow-up work. Neither incident record explains why the requests were scheduled. Rejecting closed issues at startup would have discarded useful work.
2. In [the deployed check](https://github.com/link-assistant/hive-mind/blob/e823ddc0e6ec79b18d50f4810bd9dbb5df8dfdf1/src/github-terminal-state.lib.mjs#L270-L299), every closed issue contributed the same blocker. The check kept monitoring as intended by #2144. The one-shot attempt and the watch loop then stopped before the merge call even when the issue was closed as completed.
3. [Finalization](https://github.com/link-assistant/hive-mind/blob/e823ddc0e6ec79b18d50f4810bd9dbb5df8dfdf1/src/solve.finalize.lib.mjs#L60-L70) counted any unsuccessful requested merge as incomplete and exited 1 at line 100. That rule protects genuine failures such as [unavailable permissions](https://github.com/link-assistant/hive-mind/pull/4319). Ignoring every merge failure or looking only at the first blocker would hide other problems. Reporting a merge as successful would also mislead operators about the branch.
4. The fix belongs in Hive Mind. GitHub returned the expected states and both projects accepted the follow-ups. No defect in the UI library, GitHub or the execution backend was identified for an upstream report.

## Sources and replay

- issue-*.txt contains the umbrella and both manager records with full execution IDs. comments-4420.txt records the only issue comment. Both sub-issues had no comments. The PR conversation, inline comments and reviews on 4426 were empty at intake.
- Each ui-* directory has the issue and PR records, comments, reviews, timeline event extracts and head check conclusions with job links. There were no inline comments. The public sanitized logs were downloaded with gh gist view from [340](https://gist.github.com/konard/f3fadb8947bd5e8ea7bcb9997a7f1cc0) and [341](https://gist.github.com/konard/8703cb0e0ffeff89c1cb49dbc45e59ef). Read with gzip -dc. Lines 8–10 give the version and invocation. These uploads end before monitoring. The later PR comments and the manager records establish the blocker and exit. The private manager execution streams were not attached to either report.
- previous-attempt archives the separate [4423](https://github.com/link-assistant/hive-mind/pull/4423) session at 3825c4fd9 on December 22. It ended without a code change and provides no additional merge failure evidence.
- GitHub's [issue API](https://docs.github.com/en/rest/issues/issues#get-an-issue) already supplies state_reason. The [CLI](https://cli.github.com/manual/gh_issue_view) exposes stateReason. github-schema.json records live GraphQL introspection of IssueStateReason. REOPENED belongs to open issues. The primary REST issue already travels through the link and completion checks, so the policy can be checked again at merge time without a new dependency or network request. The existing parser, tracked notices, watch markers and finalizer can carry configuration and outcomes.

## Requirements, decisions and verification

| Request | Implementation and evidence |
| --- | --- |
| Resolve #4420, #4402 and #4403 together | [PR 4426](https://github.com/link-assistant/hive-mind/pull/4426) covers the common solve path. The first regression reads both archived issue responses. The timeline above establishes that each issue was already closed at startup. |
| Keep solving when the issue is closed | The terminal probe still treats the issue as nonterminal. It evaluates the reason for diagnostics and readiness. Neither closure nor an override skips the normal checks. |
| Make the three defaults independent | With auto-merge requested, completed and duplicate permit merging, and not planned holds it. The CLI test parses all three overrides and checks Hive forwarding. Missing and unknown reasons keep the conservative hold. An open issue with REOPENED proceeds normally. |
| Cover every automatic merge path | The one-shot attempt and monitoring loop re-evaluate the primary issue from the closing-reference check after CI. The merge call checks it again on a fresh snapshot, including after draft recovery. This avoids trusting an old decision if the issue changed during CI. Explicit manual merges and the separate unsafe forced command keep their existing behavior. |
| Keep the working PR and branch intact when held | The merge result remains unsuccessful, so it cannot trigger post-merge cleanup. The fake GitHub CLI records the merge and deletion commands that would have run. Both paths hold without issuing either command and post a tracked notice with the reason and instructions. They merge in the eligible controls. |
| Report a ready task without an exit-1 failure | Only a sole issue_closed blocker on the ready path qualifies. The finalizer records held, reports what remains open in the log and Telegram and exits 0. Reporting success for the merge itself would suppress held-merge log handling. |
| Preserve genuine failures | A top-level reason is insufficient evidence. The regression checks an absent result, an inaccessible issue, an empty blocker list, mixed blockers in both orders, a lost notice and inconclusive verification. Other failures, restart limits and the no-changes exit keep their own handling. |
| Explain the causes and make future incidents diagnosable | The downloaded artifacts and timeline distinguish the policy decision from the exit decision and from possible infrastructure failures. With --verbose the terminal probe logs the raw reason and the configured decision. The existing progress and notice mechanisms handle the result. No new library or upstream change is needed. |

Run `node tests/issue-4420-closed-issue-auto-merge.test.mjs` from the repository root with dependencies installed. No live PR is merged. The fake CLI uses a clean temporary checkout, successful head checks, GitHub-recognized links and a real call through each merge path. The replay changes the issue in both directions after checks begin.

- [Before](before.txt) records the first four tests against the previous code. The completed issue was blocked, the held task exited 1, and the settings were unknown. The independent failure controls passed.
- [After](after.txt) includes the expanded CLI and finalization assertions and the two-path offline replay. The real UI pull requests were already merged when investigated, so the replay demonstrates the changed behavior without repeating those merges. Paths in stack traces are normalized.
- [Focused checks](checks.txt) lists the exit code of each related test file, including the existing terminal, review, link, completion, notice and log-attachment checks.
