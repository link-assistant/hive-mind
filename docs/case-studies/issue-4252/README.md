# Case study: issue #4252 — failure auto-commits go to the pull request branch, not to a separate branch

- Issue: https://github.com/link-assistant/hive-mind/issues/4252
- Pull request: https://github.com/link-assistant/hive-mind/pull/4263
- Triggering pull requests: https://github.com/link-assistant/hive-mind/pull/4250 (failed run) and https://github.com/link-assistant/hive-mind/pull/4251 (the PR opened from the recovery branch)
- Upstream report filed while investigating: https://github.com/link-foundation/start/issues/277

## Data in this folder

| File                           | What it is                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `data/issue-4252.json`         | Issue body and comments (`gh issue view --json`)                                   |
| `data/pr-4250-comments.json`   | Conversation comments of PR #4250, including the failure comment with the log link |
| `data/failure-log-pr-4250.txt` | The public failure log attached to PR #4250 (the Codex run that was flagged)       |
| `data/pr-4251.json`            | PR #4251, opened from `recovery/issue-4248-6263ecdcbf0b`                           |

The second incident in the issue comment happened in a private repository. Only the facts already published in that public comment are used here. No logs from that repository are stored in this public repository.

## Timeline

### Incident 1: Codex "cybersecurity risk" flag on PR #4250 (2026-12-09, UTC)

| Time     | Event (source: `data/failure-log-pr-4250.txt`)                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 08:59:17 | `solve` starts a Codex session on PR #4250 (issue #4248).                                                                                                               |
| 09:05:43 | Codex emits `turn.failed`: "This content was flagged for possible cybersecurity risk…". The work was ordinary repository maintenance, not security work.                |
| 09:05:48 | `💾 Critical error (CODEX execution failed …)`: `tests/issue-4248-codex-state.test.mjs` is modified and uncommitted.                                                    |
| 09:06:17 | `✅ Uncommitted changes preserved as 8805580c on recovery/issue-4248-6263ecdcbf0b` (the #2315 design: never touch the PR branch).                                       |
| 09:06:20 | The push creates a new branch. GitHub answers with `remote: Create a pull request for 'recovery/issue-4248-6263ecdcbf0b' on GitHub by visiting: …/pull/new/recovery/…`. |
| 09:15:01 | PR #4251 is opened from `recovery/issue-4248-6263ecdcbf0b`. Now one change is spread over two PRs.                                                                      |
| 09:20:50 | Issue #4252 is filed: "Security errors and all other errors must not produce separate pull requests or branches by default".                                            |

### Incident 2: OOM kill, then a duplicate PR (from the public issue comment, 2026-12-09)

1. A container cgroup OOM (`oom_kill=5`, `OOMKilled=true`) killed the AI tool with exit code 137.
2. `critical-error-commit.lib.mjs` put the uncommitted work on `recovery/<branch>` (commit `b88335bb`). The PR branch stayed at its first `.gitkeep` commit.
3. The session monitor tried to recover:
   - `start-command` could not `docker start` the stopped container. The record had `--env` entries, so it chose a `docker-snapshot` resume.
   - The snapshot's disk preflight then failed with `ENOENT: statfs '/var/lib/docker'`, so recovery used a fresh container.
4. The fresh run was started with the **issue** URL plus `--resume`. Auto-continue skipped the existing young PR because it still only had the `.gitkeep` placeholder. The run opened a second PR from `main`.
5. The work on `recovery/<branch>` was never seen by the recovery run. Hours of work were redone from scratch.

## Requirements

| #   | Requirement (source)                                                                                                                                    | Status | Implementation                                                                                                                                                                                                                                    | Verification                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| R1  | Security errors and all other errors do not create separate PRs or branches by default (issue)                                                          | Done   | `commitUncommittedChangesOnCriticalError` commits to the checked-out PR branch: `update-ref` with compare-and-swap, then a normal (non-force) push.                                                                                               | `tests/failure-auto-commit-direct-to-pr-branch-4252.test.mjs` "default", `tests/test-issue-1845-failure-auto-commit.mjs` |
| R2  | Emergency commit of the uncommitted changes directly in the existing PR branch (issue)                                                                  | Done   | Same helper. The commit subject is `🛟 Auto-commit uncommitted work on failure (<reason>)`. The failure comment names the branch and gives `git revert <sha>`.                                                                                    | `tests/critical-error-recovery-keeps-pr-branch-clean-2315.test.mjs`, `tests/failed-recovery-stays-draft-2263.test.mjs`   |
| R3  | Every failure path, checked across the whole codebase (issue + comment: critical errors, tool exits, OOM/SIGKILL, budget exhaustion, no-progress stops) | Done   | All callers share the one helper: `solve.mjs` (tool failure, usage limit), `solve.error-handlers.lib.mjs` (uncaught errors/signals), `auto-restart-exhaustion.lib.mjs`, `session-progress.lib.mjs`, `claude.thinking-block-recovery.lib.mjs`.     | Source wiring test in the #4252 test file; `rg commitUncommittedChangesOnCriticalError src`                              |
| R4  | A separate branch only when explicitly requested, disabled by default (issue)                                                                           | Done   | `--auto-commit-to-recovery-branch` (solve option) and `HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH=true`. Both are off by default.                                                                                                                   | #4252 test "env opt-in", `tests/recovery-branch-restore-4079.test.mjs`, `tests/test-docs-options-sync.mjs`               |
| R5  | Fall back to `recovery/<branch>` only when a direct commit is impossible: detached HEAD, protection/permission rejection, git failure (comment)         | Done   | `directCommitBlocker` covers a missing branch, a detached HEAD or another branch checked out, and a merge/rebase/cherry-pick in progress. A failed `update-ref` falls back too. A rejected push is rolled back, then falls back.                  | #4252 tests "detached HEAD", "merge in progress", "pre-receive rejection"                                                |
| R6  | Keep the `classifyUntrackedFiles` filtering (comment)                                                                                                   | Done   | Unchanged filter. Files that were only `git add`-ed are now also run through it and kept.                                                                                                                                                         | #4252 tests "filtered" and "staged-only file"                                                                            |
| R7  | Fix the inconsistency: `limitReached` committed directly with an unfiltered `git add -A` (comment)                                                      | Done   | `solve.mjs` sends limit and failure auto-commits through the shared filtered helper. The explicit `--auto-commit-uncommitted-changes` keeps its documented behaviour.                                                                             | Source wiring test                                                                                                       |
| R8  | Recovery must continue the work, not orphan it (comment, incident 2)                                                                                    | Done   | `buildResumeCommand` resumes with the PR URL the run already resolved (`sessionInfo.resolvedPullRequestUrl`, same repository only), not the issue URL.                                                                                            | #4252 test "kill-recovery resume uses the PR URL", `tests/test-issue-2109-killed-resume.mjs`                             |
| R9  | Case study with logs, timeline, root causes, solutions and online research (issue)                                                                      | Done   | This folder                                                                                                                                                                                                                                       | —                                                                                                                        |
| R10 | Debug/verbose output where data was missing (issue)                                                                                                     | Done   | The helper logs the porcelain status (verbose), the skipped files, the target branch and the fallback reason. Push errors are logged with URLs and credentials removed.                                                                           | Visible in test logs and in `experiments/issue-4252-direct-commit.mjs`                                                   |
| R11 | Report related issues in other repositories (issue)                                                                                                     | Done   | https://github.com/link-foundation/start/issues/277 covers the `--env` → docker-snapshot → `statfs` ENOENT problem, with a reproduction, workarounds and a suggested fix. The Codex false-positive flag is already reported upstream (see below). | `experiments/issue-4252-start-command-resume-plan.cjs`                                                                   |

## Root causes

1. **Design choice from #2315.** Failure preservation was written to _never_ touch the PR branch. It always force-pushed a sibling `recovery/<branch>`. That protected the PR from build output at a time when the commit was unfiltered. Since #2315/#3248 the commit is filtered (`classifyUntrackedFiles`), so the reason for keeping the work away from the PR no longer holds. Meanwhile the separate branch:
   - is invisible to the next run, which only checks out the PR branch (#4079 added a restore step, but only for runs that resume the same PR);
   - prompts GitHub to suggest "Create a pull request for 'recovery/…'", which is how #4251 came about;
   - has the same visibility as the PR branch, so it hides nothing.
2. **Kill recovery restarted from the issue URL.** `buildResumeCommand` reused the original `solve <issue-url>` arguments. Auto-continue skips PRs that are still placeholders (`.gitkeep` only), and the work had gone to the recovery branch, so the PR still looked like a placeholder. The recovery opened a duplicate PR from `main`. Root causes 1 and 2 together lost the work.
3. **The paths were inconsistent.** The `limitReached` path in `solve.mjs` ran the tool's own `checkForUncommittedChanges` (`git add -A`, unfiltered, straight to the branch). Every other failure path used the filtered helper but diverted to the recovery branch.
4. **Outside hive-mind: the false-positive flag.** Codex's cyber-safety classifier stops ordinary work. This is the most common failure that leaves uncommitted work behind in these runs. It cannot be fixed here, so the important thing is that the work survives on the PR branch.
5. **Outside hive-mind: `start-command` resume mode.** A stored `--env` forces `docker-snapshot`. Its preflight then calls `statfs` on the daemon's data root from the client filesystem, which fails when the client is containerized. Reported in link-foundation/start#277.

## Solution

`src/critical-error-commit.lib.mjs`:

1. Build the snapshot in a **private index** (`GIT_INDEX_FILE=.git/hive-mind-recovery.index`):
   - `read-tree HEAD`, then `add -u`;
   - add the untracked files that pass the filter, plus files that were only staged;
   - then `write-tree` and `commit-tree -p HEAD`.

   The working tree is never modified. Build output and AI tool state stay out.

2. **Default target: the PR branch.**
   - `git update-ref refs/heads/<branch> <commit> <oldHead>` is a compare-and-swap. It only moves the branch if nothing else moved it in the meantime ([git-update-ref docs](https://git-scm.com/docs/git-update-ref)).
   - Then `git reset -q` resyncs the index; the working tree already matches.
   - Then a normal, non-force `git push origin refs/heads/<b>:refs/heads/<b>`.
3. **Fallback.** If the push is rejected (protected branch, missing permission, a pre-receive hook), the local ref is moved back to the old head. The commit then goes to `recovery/<branch>` exactly as before. The failure comment says why, without remote URLs or tokens.
4. **Opt-in to the old layout:** `--auto-commit-to-recovery-branch` / `HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH=true` (`config.lib.mjs` → `criticalErrorRecovery.useRecoveryBranch`).
5. **One deadline.** All git calls of one preservation share `AbortSignal.timeout(5 min)`, so a hung push cannot keep a failing run alive. The file no longer needs a `require-exec-timeout` lint baseline.
6. **Reporting.**
   - `describePreservedWork`, the subscription-error report and the budget-exhaustion and no-progress failure comments say where the work went: "committed and pushed to this pull request's branch … as `abcd1234` … `git revert abcd1234`", or the recovery branch together with the reason.
   - `target` is returned so callers can branch on it.

`src/session-resume.lib.mjs`: `resumablePullRequestUrl` / `buildResumeCommand` resume a killed `/solve <issue>` with the PR it already opened.

### Alternatives considered

| Option                                                          | Why not chosen                                                                                                                                                                 |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `git add -A && git commit` on the PR branch                     | Commits build output, binaries and AI tool state (#2315, #3248). It also changes the real index, which could be mid-merge.                                                     |
| `git stash` + push stash ref                                    | Stashes are local-only and do not survive a fresh container or clone.                                                                                                          |
| Keep `recovery/<branch>` and teach every consumer to restore it | This is what #4079 did. It does not cover fresh runs (incident 2), and it still creates branches and invites duplicate PRs (incident 1).                                       |
| `git push --force-with-lease` to the PR branch                  | A fast-forward needs no force. A plain push fails safely if someone pushed in between, and that failure triggers the fallback.                                                 |
| Libraries (`simple-git`, `isomorphic-git`)                      | The project runs git through `command-stream` everywhere. The plumbing used (`read-tree`, `write-tree`, `commit-tree`, `update-ref`) is stable git. A dependency adds nothing. |

## Online research

- OpenAI's [Codex cyber-safety page](https://developers.openai.com/codex/concepts/cyber-safety) says legitimate activity can occasionally be flagged and asks for `/feedback` reports. Community reports describe the same false positives during ordinary development, for example [an E2EE chat app](https://community.openai.com/t/repeated-cybersecurity-safeguard-interruptions-during-local-e2ee-application-development-and-qa/1406179) and [a Python-to-TypeScript migration](https://community.openai.com/t/cybersecurity-warning-blocks-ordinary-python-to-typescript-migration-work/1407676). A third-party summary lists the openai/codex reports [#63092 and #63583](https://smartscope.blog/en/blog/codex-flagged-possible-cybersecurity-risk-official-fixes-2026/). The problem is already known upstream, so no duplicate report was filed.
- [git-update-ref](https://git-scm.com/docs/git-update-ref): with `<oldvalue>` the update happens only if the ref currently equals it. This is the guarantee the direct commit relies on.
- GitHub rejects pushes to protected branches, and pushes blocked by pre-receive hooks, with `remote rejected` / `protected branch hook declined`. A plain non-force push exits non-zero in those cases, and that is the signal for the fallback.

## Known limitations

- The _printed_ manual resume commands (`buildSolveResumeCommand` in the failure comment) still show the URL the run was started with. For an issue URL, auto-continue now finds the PR, because the PR branch has real commits instead of only `.gitkeep`.
- If the PR branch is protected against the bot's pushes, the work still goes to `recovery/<branch>`, and the comment says why.

## Reproduce

```bash
node experiments/issue-4252-direct-commit.mjs            # direct / detached / rejected / requested scenarios in temp repos
node --test tests/failure-auto-commit-direct-to-pr-branch-4252.test.mjs
node experiments/issue-4252-start-command-resume-plan.cjs <start-command package dir>
```
