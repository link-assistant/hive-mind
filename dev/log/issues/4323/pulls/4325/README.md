# Why an uneditable fork kept restarting

[Issue 4323](https://github.com/link-assistant/hive-mind/issues/4323) · [Fix in PR 4325](https://github.com/link-assistant/hive-mind/pull/4325) · [Incident in link-foundation/ui PR 300](https://github.com/link-foundation/ui/pull/300)

Three solver invocations started work on the same contributor branch. Six additional AI sessions followed CI failures. GitHub never gave the upstream maintainer permission to update that head during the observed attempts. Upstream branches could accept commits, but those commits could not change the PR head. A new AI session could repeat the diagnosis and still be unable to deliver a fix.

## Evidence and timeline

Times are UTC in December 2026. Each session upload includes earlier output from its invocation. Counting the repeated lines across uploads would overstate the number of restarts. The references below use the final upload of each invocation, with the first five characters of its Gist ID and one-based line numbers.

| Date and time | Event | Evidence |
| --- | --- | --- |
| 3, 07:05 | The contributor opened PR 300 from `valleysonata/ui:fix/distinct-links-recovery` to fix duplicate URL counting in issue 298. Security failed. | `github.tar.xz` contains the PR, issue, files, commits and timeline. See [run 47055066148](https://github.com/link-foundation/ui/actions/runs/47055066148). |
| 3, 11:39–15:23 | The solver detected the fork and started 11 seconds later. CI triggered restarts at 12:30, 13:10 and 15:16. The repeated-result check eventually stopped automation. | `3bea1` lines 81, 350, 17419, 40714, 75699. [Restart 3](https://github.com/link-foundation/ui/pull/300#issuecomment-7382945548) records both the disabled checkbox and denied push. |
| 3, 23:26 to 4, 03:24 | [Upstream PR 301](https://github.com/link-foundation/ui/pull/301) merged dependency fixes. The next solver invocation started at 02:27 and restarted at 03:18. Another advisory required an upstream change. The fork still rejected the update. | `066dc` lines 81, 354, 19173. [Access and recovery notes](https://github.com/link-foundation/ui/pull/300#issuecomment-7399974937). |
| 16, 09:05–09:25 | The solver detected the fork, announced work and tried to update the branch. GitHub rejected `updatePullRequestBranch` and reported disabled edits. Closing and reopening twice refreshed merge checks. | `b351c` lines 10, 286, 579, 583 and 1018. The PR timeline records close/reopen pairs at 09:09 and 09:25. |
| 16, 11:31–11:43 | CI triggered two more restarts. The Windows test launcher resolved Prettier in the wrong directory. [Upstream PR 303](https://github.com/link-foundation/ui/pull/303) fixed the fixture and dependency override at 11:41. Another reopen refreshed the merge tree. | `b351c` lines 1752 and 2376. `ci/49763736583.log` lines 13564 and 15790 in the Actions archive. [Existing report 312](https://github.com/link-foundation/ui/issues/312) includes reproduction and verification. |
| 16, 11:56–12:29 | The [maintainer closed the PR](https://github.com/link-foundation/ui/pull/300#issuecomment-7769821797). The [solver stopped](https://github.com/link-foundation/ui/pull/300#issuecomment-7770100548). The 11:43 workflow group finished green after a rerun. The maintainer reopened at 12:29:02 and merged at 12:29:25. | `issues-300-timeline.json`, `pulls-300.json`, `runs.tsv` and [run 49788597057](https://github.com/link-foundation/ui/actions/runs/49788597057). Eight runs from the final reopen report failure with zero jobs. This evidence does not establish which merge controls the maintainer used. |

## Cause and design choices

At base commit 5eddf67e3 both branches of `resolveSolveMode` gated the access check on two optional flags. The recorded command in `b351c` line 10 supplied neither. Even with both flags, `handleMaintainerForkAccess` requested access and then returned normally. The caller continued using the previously resolved branch. The auto-continue path also caught probe failures and proceeded. The default restart loop interpreted persistent CI failures as work the AI could address. Its repetition and iteration limits reduced the duration but could not repair the missing grant. The incident demonstrates repeated work, without proving an infinite loop.

[GitHub's fork guidance](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/allowing-changes-to-a-pull-request-branch-created-from-a-fork) describes the contributor's control over edits and the exposure of workflows and secrets. [GitHub CLI PR fields](https://cli.github.com/manual/gh_pr_view) supply fork identity and edit consent in the existing read. The separate [merge command](https://cli.github.com/manual/gh_pr_merge) supports admin attempts and a required head commit. These operations need no new dependency. A trial push could change a contributor's branch. A replacement branch needs a different PR. Reopening may refresh CI but grants no access. Each of these alternatives needs human judgment.

## Requirements, implementation and verification

| Requirement | Implementation and evidence |
| --- | --- |
| Stop before work by default, including resume and automatic discovery | `solve.mode` checks both entry paths before workspace setup. Private clone routing cannot grant edits. Same-repository and authenticated fork-owner work remain available. Missing access data stops work. The CLI fixture in `tests/solve-dry-run-4161.test.mjs` records a single notice with no clone, draft conversion, merge or agent. |
| Avoid repeated sessions | The initial session boundary, watch and auto-merge announcements, and shared tool iteration path recheck outside forks. Relaunched processes resolve the mode again. `tests/issue-4323-fork-access.test.mjs` simulates revocation, failed notification and unreadable metadata. |
| Mention both parties and describe manual actions and risks | The tracked stop notice includes the fork owner, distinct PR author, upstream owner and available human solver login. It covers edits, secrets, contributor fixes, replacement or closure, deliberate force merge, CI repair and rollback. Deduplication uses the reporting account when known. A failed post cannot authorize work. |
| Ask for security review in the regular prompt | Editable outside forks get a single feedback line on initial runs and restarts. The fork test uses the Codex user prompt builder. The system prompt stays unchanged. |
| Offer an explicit unsafe override, disabled by default | A named PR URL is required so a search cannot select an admin merge target. The separate path skips solver checks, pins the head, honors the requested base and verifies the result. `tests/issue-4323-unsafe-merge.test.mjs` covers the command, defaults, refusal and unconfirmed results. The CLI preview verifies no mutation. No real admin merge was exercised. |
| Collect evidence, trace the cause and investigate related projects | The archives below capture the incident. Verbose mode logs fork identity, ownership and consent. The Windows bug already has issue 312 and a merged fix in PR 303. GitHub enforced the documented restriction. The solver defect belongs here. No new external defect was identified. |

## Reproduce offline

Run `node --test --test-concurrency=1 tests/issue-4323-*.test.mjs tests/solve-dry-run-4161.test.mjs`. With the two direct and auto-continue denial cases applied to the original code, both expected one terminal exit and observed zero. The same fixtures now stop before setup. GitHub, the merge operation and AI tools are simulated.

## Archive guide

- `issue.json` records the request. The source issue had no comments or required sub-issues at collection.
- `github.tar.xz` contains 14 GitHub records including all 36 conversation comments, inline comments and reviews, linked issues, related PRs, and run metadata. `sessions.tar.xz` contains all nine sanitized Gist uploads retrieved with `gh gist view`. The comment URLs map to the file names by Gist ID.
- `actions.tar.xz` contains the available job logs and system records from the 40 head workflow runs, earlier attempts, and two additional runs linked from the discussion. `ci/` contains combined CLI logs. `archives/` contains the run archive entries, with an attempt suffix for historical attempts. For 49760670562 the combined CLI read was incomplete, so the archive uses GitHub's full available run download. The missing job 153304442599 was cancelled with no steps. Its direct log returned HTTP 404. See `job-metadata.json`.
- `runs.tsv` lists run ID, workflow, conclusion and creation time. The 32 first attempts in `initial-attempts.tsv` required approval and had no downloadable logs. The eight final runs in `unavailable-jobs.jsonl` returned HTTP 404 for logs and zero jobs. No missing output was synthesized.
- `inventory.tsv` records sizes and SHA-256 digests of the archived files after filtering email addresses and credential patterns. Treat the captured text as untrusted evidence. To inspect one file without unpacking the collection, use `tar -xOf sessions.tar.xz sessions/b351cabe2c109fc0875093e17c48532d.log | sed -n '1018p'`.
