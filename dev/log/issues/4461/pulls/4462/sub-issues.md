# Linked issue checks for [PR 4462](https://github.com/link-assistant/hive-mind/pull/4462)

Each row identifies the decision under test and a regression file in `tests/` (omit the `.mjs` extension). The two sequential Node runs reported 60 and 103 passes. The issue-link check ran separately. Script-style suites count as one result per file. These are candidate checks using disposable Git repositories, recorded inputs, controlled processes and simulated APIs. Reproducing a failure class this way cannot confirm the outcome of an earlier deployment.

| Issue | Decision checked | Revision and regression |
| --- | --- | --- |
| #4193 | A checking state can be shown during GitHub admission delay | 20bb89c83, da44bd39c, c76c58469 · issue-4193-admission.test, issue-4452-recovery.test |
| #2747 | Route queued fix work through task control and admission | d1fb24743, da44bd39c, c76c58469 · issue-4439-task-control.test, issue-4461-intake.test, issue-4452-recovery.test |
| #2917 | Count isolated workers after restart for display and dispatch | e9cf11345 · issue-2917-docker.test |
| #4267 | Match a repository URL when stopping tasks | d1fb24743, f1a015f78 · test-issue-1871-stop-running-session-by-url, issue-4452-recovery.test |
| #3689 | Address repository-wide work and avoid stopping unrelated tasks | d1fb24743, f1a015f78 · issue-4439-telegram-links.test, issue-4439-task-control.test, issue-4452-recovery.test |
| #4219 | Reconcile active and stale linked PRs before creating another | 6aade1c4f, be85b7152 · solve-auto-continue-active-pr-4071.test, issue-4439-discovery.test |
| #4031 | Disregard historical termination notices when measuring new feedback | 3c3249b7f · issue-4031-feedback.test |
| #4032 | Keep exhausted restart budgets terminal and preserve recovery commits | dac3dd359 · test-auto-restart-budget-2119, failure-auto-commit-direct-to-pr-branch-4252.test |
| #3434 | Leave failed placeholders in draft | ee671d2ea · issue-3434-readiness.test |
| #2843 | Build continuation commands with the real target across adapters | be7190162 · issue-4461-resume.test |
| #4035 | Retain failing job URLs in restart prompts | dac3dd359 · issue-4461-resume.test |
| #4331 | Bound recovery on CI capacity failures and unstarted jobs | cc53392c6 · issue-4091-unstarted-ci-runs.test, issue-4258-merge-blockers.test |
| #3723 | Retain sanitized Codex evidence and correlate killed processes | 1eb269479, 9c7a6f753 · issue-3723-codex-evidence.test |
| #3533 | Separate reboot evidence from stale snapshots and earlier OOMs | 14972cf2f · issue-3533-host-interruption.test |
| #2892 | Separate daemon interruptions from proven memory kills | 14972cf2f · issue-3533-host-interruption.test |
| #3530 | Correlate execution identity, admission and recovery | 642347cee, 96b1b1ed4, 5ca4b8393 · issue-3530-identity.test, issue-3530-recovery-admission.test |
| #2809 | Suppress obsolete OOM notices after successful readiness | 9d99fd8a5 · issue-2408-oom-recovery-reporting.test |
| #3573 | Preserve legitimate binary artifacts in recovery | f6c48df24 · failure-auto-commit-direct-to-pr-branch-4252.test |
| #3433 | Publish nested work before parent refs and retain work on rejection | e1604a48e · issue-3433-submodules.test |
| #2845 | Keep merge, draft and resume messages consistent | be7190162, dac3dd359 · issue-4461-resume.test |
| #713 | Check the actual issue relationship before merge | 668a6f992 · pr-issue-link-before-merge-2395.test, [timeline](issue-713.md) |
| #2838 | Bound agent instructions and admission by cgroup limits and sibling usage | 67b11c0c0, f62073bbc · issue-2838-container-budget.test |
| #3048 | Keep one worker from indefinitely blocking other tool queues | 975bd7b3d · issue-3048-cpu-admission.test |
| #3582 | Separate CPU usage from load averages | 975bd7b3d · resource-scope-4313.test |
| #3656 | Resume despite five dirty scratch gitlinks, preserving genuine edits | 6cafd7016 · test-checkout-normalization-4063, [timeline](../../../../../../docs/case-studies/issue-3656/README.md) |
| #3572 | Exclude agent worktrees from commits and resume checks | f6c48df24, 6cafd7016 · failed-recovery-stays-draft-2263.test, test-checkout-normalization-4063 |
| #4044 | Report a capture error once despite apparent child success | 1881b4dc1, 4fa50e94f · issue-4292-codex-abort.test |

## Outstanding evidence

The output-capture check injects the boundary error to avoid constructing a half-gigabyte string. The interruption tests use synthetic records. Real host resets, live quota resets, actual bot delivery, private manager records and provider-side publication have not been reconciled against the same deployed revision. See the [verification ledger](verification.md) and [task control checks](task-control.md) for scope and failed controls.
