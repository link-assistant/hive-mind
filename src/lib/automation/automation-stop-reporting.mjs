#!/usr/bin/env node

/**
 * Announce on GitHub *why* a long-running automation loop stopped.
 *
 * Issue #2144: `--auto-restart-until-mergeable` and `--watch` used to exit
 * silently on several paths (terminal GitHub entity states, tool execution
 * failures, auto-resume limit). The reported incident stopped the loop on an
 * open, mergeable pull request because its linked issue was closed, and left
 * no GitHub comment at all — from the pull request's point of view the
 * automation simply vanished.
 *
 * Two things live here:
 *   1. A registry that turns an internal stop reason into human-readable text
 *      (what happened, what it means, what the user should do next).
 *   2. `reportAutomationStop`, which posts that text as a deduplicated,
 *      tracked tool comment. Every stop path calls it, so "we stopped and
 *      exactly why" is always published.
 *
 * The module is intentionally free of top-level `command-stream` /`use-m`
 * imports: the comment builders are pure functions and can be unit-tested
 * without a GitHub environment. The `$` helper is passed in by callers.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2144
 */

import { evidenceText } from '../github/merge/merge-prerequisites.mjs';
import { AUTOMATION_STOPPED_MARKER, AUTO_MERGE_BLOCKED_MARKER, SOLUTION_DRAFT_FAILED_MARKER, postTrackedComment } from '../github/comments/tool-comments.mjs';

export { AUTOMATION_STOPPED_MARKER, AUTO_MERGE_BLOCKED_MARKER };

/**
 * Issue #4087: stop reasons that only repeat a failed AI session. When the
 * "Solution Draft Failed" comment for that session is already on the pull
 * request (it carries the error, the models and the log, and says the session
 * ended), a "🛑 Automation stopped: the AI session failed" comment two seconds
 * later says nothing new, so it is not posted.
 */
export const SESSION_FAILURE_STOP_REASONS = Object.freeze(['tool_failure', 'tool_failure_after_resume']);

/**
 * @param {string} reason internal stop reason
 * @param {boolean|null} [failureReported] whether a "Solution Draft Failed" comment for this session reached the target
 * @returns {boolean} true when the stop comment would only duplicate that failure comment
 */
export const isStopAlreadyReportedByFailureComment = (reason, failureReported) => failureReported === true && SESSION_FAILURE_STOP_REASONS.includes(String(reason));

/**
 * Human-readable descriptions for every stop reason the solver can return.
 *
 * `canComment: false` marks reasons where the comment target itself is gone
 * (deleted repository / pull request), so posting is skipped instead of
 * producing a guaranteed API failure.
 */
const REVIEW_ATTACHED_LOG_STEP = 'Review the attached working session log for the failure, fix the cause, and re-run the command.';

/**
 * Issue #2301: the failure log is attached right before the stop comment, but
 * that upload can fail (link-foundation/meta-language#196: HTTP 408 on a 165 MB
 * log). The comment must not point the reader to a log that is not there.
 *
 * @param {string[]} nextSteps
 * @param {boolean|null} logAttached true: attached; false: the upload failed; null: not attempted
 * @returns {string[]}
 */
const describeLogStep = (nextSteps, logAttached) => {
  if (logAttached === true) return nextSteps;
  const replacement = logAttached === false ? 'The working session log could not be attached: the "Log Upload Failed" comment says why and where the complete log is kept. Review that log for the failure, fix the cause, and re-run the command.' : 'Review the working session log for the failure, fix the cause, and re-run the command.';
  return nextSteps.map(step => (step === REVIEW_ATTACHED_LOG_STEP ? replacement : step));
};

export const STOP_REASONS = {
  merge_prerequisite: {
    title: 'a declared merge prerequisite remains unresolved',
    detail: 'Merge policy blocked the automatic merge.',
    nextSteps: ['Resolve the dependency or correct the declaration, then retry auto-merge.'],
  },
  merge_prerequisite_unverified: {
    title: 'merge prerequisites could not be verified',
    detail: 'The pull request description or session summary could not be checked.',
    nextSteps: ['Check access to the description and session summaries, then retry auto-merge.'],
  },
  permission_check_unavailable: {
    title: 'merge permission check temporarily unavailable',
    detail: 'GitHub did not provide a usable permission result.',
    nextSteps: ['Retry once GitHub responds.'],
  },
  insufficient_permissions: {
    title: 'insufficient merge permissions',
    detail: 'GitHub confirmed read-only access.',
    nextSteps: ['Ask a maintainer to merge the pull request.'],
  },
  fork_edits_blocked: {
    title: 'fork maintainer edits unavailable',
    detail: 'The solver cannot safely update this pull request branch.',
    nextSteps: ['Ask the fork owner to enable maintainer edits or review the pull request manually.'],
  },
  fork_no_write_access: {
    title: 'fork without upstream write access',
    detail: 'Auto-merge is unavailable in fork mode.',
    nextSteps: ['Ask a maintainer to merge the pull request.'],
  },
  base_branch_guard_failed: {
    title: 'base branch check failed',
    detail: 'The requested target branch could not be verified.',
    nextSteps: ['Check the pull request base branch and retry.'],
  },
  pull_request_closed: {
    title: 'the pull request was closed without merging',
    detail: 'A closed pull request can never become mergeable, so continuing to work on it would be pointless.',
    nextSteps: ['Reopen the pull request and re-run the command to continue.'],
  },
  pull_request_unavailable: {
    title: 'the pull request is no longer accessible',
    detail: 'GitHub answered with 404/410 for this pull request (deleted, transferred, or access revoked).',
    nextSteps: ['Verify the pull request still exists and that the token has access to it.'],
    canComment: false,
  },
  repository_unavailable: {
    title: 'the repository is no longer accessible',
    detail: 'GitHub answered with 404/410 for the repository (deleted, renamed, made private, or access revoked).',
    nextSteps: ['Verify the repository still exists and that the token has access to it.'],
    canComment: false,
  },
  source_branch_unavailable: {
    title: 'the source branch of the pull request is gone',
    detail: 'The head branch (or its repository) is no longer accessible, so no further commits can be pushed to this pull request.',
    nextSteps: ['Restore the source branch, or open a new pull request from a branch that still exists.'],
  },
  target_branch_unavailable: {
    title: 'the target branch of the pull request is gone',
    detail: 'The base branch (or its repository) is no longer accessible, so this pull request can never be merged as-is.',
    nextSteps: ['Restore the base branch, or retarget this pull request to an existing branch.'],
  },
  terminal_github_entity_error: {
    title: 'a GitHub entity required by this automation is no longer accessible',
    detail: 'A repository, pull request, or branch answered with 404/410 while checking CI status.',
    nextSteps: ['Verify the repository, pull request, and branches still exist and that the token has access to them.'],
  },
  usage_limit_reset_unknown: {
    title: 'Antigravity reported quota exhaustion without a reset time',
    detail: 'The Antigravity error and the account quota report did not provide an active reset time. The automation stopped after attempting to preserve unfinished work.',
    nextSteps: ['Check `agy usage` and re-run after the quota resets.'],
  },
  auto_resume_limit_reached: {
    title: 'the usage-limit auto-resume budget was exhausted',
    detail: 'The AI session hit provider usage limits more times than `--auto-resume-max-iterations` allows.',
    nextSteps: ['Re-run the command after the usage limit resets, or raise `--auto-resume-max-iterations`.'],
  },
  tool_failure: {
    title: 'the AI session failed',
    // Issue #3922: state what the loop did, not a guess about what a restart would do.
    detail: 'The AI tool reported an error that is not a usage limit. The loop restarts the AI to address pull request feedback, CI results and merge state, not to repeat a failed session, so it stopped and reports the error here instead of retrying it blindly.',
    nextSteps: [REVIEW_ATTACHED_LOG_STEP, 'If the work is actually complete (the error came from a status command such as `gh pr checks` on a pull request without CI), re-run the command to resume the loop.'],
  },
  tool_failure_after_resume: {
    title: 'the AI session failed after resuming from a usage limit',
    detail: 'The session was resumed once the usage limit reset, but the resumed run exited with an error.',
    nextSteps: [REVIEW_ATTACHED_LOG_STEP],
  },
  merge_failed: {
    title: 'GitHub refused the merge',
    detail: 'Every merge requirement was satisfied, but the merge API call itself failed (branch protection, required reviews, or a race with another push).',
    nextSteps: ['Check the branch protection rules and required reviews, then merge manually or re-run the command.'],
  },
  issue_closed: {
    title: 'the linked issue is closed, so auto-merge was held back',
    detail: 'The closure reason of the linked issue prevents automatic merging under the current settings.',
    nextSteps: ['Reopen the linked issue and re-run the command so auto-merge can complete.', 'Or merge this pull request manually — it is ready.'],
  },
  issue_unavailable: {
    title: 'the linked issue is no longer accessible, so auto-merge was held back',
    detail: 'The pull request is ready to merge. A missing issue never stops work on the pull request — it only blocks the automatic merge.',
    nextSteps: ['Restore or re-create the linked issue and re-run the command so auto-merge can complete.', 'Or merge this pull request manually — it is ready.'],
  },
  missing_closing_references: {
    title: 'the pull request does not close every required issue, so auto-merge was held back',
    detail: 'Merging would close only some of the issues this pull request was asked to close. A missing closing reference never stops work on the pull request — it only blocks the automatic merge.',
    nextSteps: ['Add the missing `Fixes #N` lines to the pull request description (one keyword per issue) and re-run the command so auto-merge can complete.', 'Or merge this pull request manually if leaving those issues open is intended.'],
  },
  incomplete_issue_requirements: {
    title: 'the issue requirements are not verified as complete, so auto-merge was held back',
    detail: 'The pull request description has no current requirements report with evidence for every issue requirement.',
    nextSteps: ['Complete every listed requirement, refresh the requirements report for the current commit, and re-run the command.'],
  },
  no_progress_between_sessions: {
    title: 'two consecutive AI sessions produced identical results',
    detail: 'The AI session ended with the same working tree and the same commit as the session before it (its final message is not compared: a reworded report of the same blocker is not progress). Restarting again would repeat the same session at the same cost, so the remaining restart budget was left unused.',
    nextSteps: ['Read the two working session logs named below to see what the AI kept doing.', 'Fix the blocker it kept hitting (a missing toolchain, an unreachable service, an impossible instruction), then re-run the command.', 'Or re-run with different instructions so the next session has something new to work with.'],
  },
  repeated_ci_failure: {
    title: 'the same CI failure repeated restart after restart',
    detail: 'The same checks failed with the same output after several AI sessions in a row, although each session was free to change the code. A check that reports progress (for example more tests passing) or reports no output never stops the run this way.',
    nextSteps: ['Open the failing check runs named below and read why they fail.', 'Fix what the AI cannot (a secret, a runner, a flaky or broken check), or give it new instructions in a comment, then re-run the command.', 'Set HIVE_MIND_CI_FAILURE_REPEAT_STOP to a higher number, or 0, to allow more identical restarts.'],
  },
  ci_not_started: {
    title: 'workflow runs on the HEAD commit never started',
    detail: 'Workflow runs on the HEAD commit stayed `queued` or `pending` for longer than `HIVE_MIND_STUCK_PENDING_RUN_STOP_MINUTES` (a `concurrency` queue, no available runner, or GitHub Actions disabled or degraded for the repository). They were not cancelled or re-run, so they keep their place in the queue. Waiting longer would only hold this process without making progress.',
    nextSteps: ['Open the runs linked below: check that GitHub Actions is enabled for the repository and runners are available, and which runs hold the concurrency group of this workflow; let them finish, or cancel them.', 'Once the runs have finished, merge this pull request or re-run the command to continue monitoring.'],
  },
  ci_runner_capacity: {
    title: 'GitHub Actions reported constrained runner capacity',
    detail: 'GitHub reports longer queue times for the requested runners. Restarting the agent cannot provide runner capacity.',
    nextSteps: ['Keep queued jobs in place. Check the Actions queue and resume monitoring when runners are available.'],
  },
  ci_approval_required: {
    title: 'CI waits for a maintainer to approve the workflow runs',
    detail: 'Workflow runs or check runs on the HEAD commit are `action_required` (first-time contributor or fork pull request), or stayed `waiting` for a deployment review longer than `HIVE_MIND_STUCK_PENDING_RUN_STOP_MINUTES`. Manual action required: the AI cannot approve them, so a CI-verified mergeable state cannot be reached and `--auto-merge` is blocked. Restarting the AI would not change that.',
    nextSteps: ['Approve the runs linked below (or reject them), then re-run the command to continue monitoring.', 'Or review, test and merge the pull request manually.'],
  },
  actions_disabled: {
    title: 'GitHub Actions is disabled for the repository',
    detail: 'This pull request would trigger CI workflows, but GitHub Actions is disabled for the repository, so no workflow run will ever start or report a result. Manual action required: a CI-verified mergeable state cannot be reached, so `--auto-merge` is blocked. Waiting or restarting the AI would not change that.',
    nextSteps: ['Enable GitHub Actions in the repository settings (Settings → Actions → General), then re-run the command to continue monitoring.', 'Or review, test and merge the pull request manually.'],
  },
  watch_timeout: {
    title: 'the watch timeout was reached',
    detail: 'The monitoring loop ran for its whole wall-clock limit (`--auto-restart-until-mergeable-timeout-hours`) without the pull request becoming mergeable.',
    nextSteps: ['Review what the last checks were waiting for (details below), resolve it, and re-run the command.'],
  },
  watch_stalled: {
    title: 'GitHub stopped answering the monitoring checks',
    detail: 'Several monitoring checks in a row did not get an answer from GitHub within their deadline. Each stalled check was logged with what it was waiting for; continuing would only hold this process without information.',
    nextSteps: ['Check https://www.githubstatus.com and the network of the machine that runs the command.', 'Re-run the command to continue monitoring once GitHub answers again.'],
  },
  watch_stopped: {
    title: 'watch mode stopped',
    detail: 'The watch loop reached a state where it can no longer make progress.',
    nextSteps: ['Re-run the command once the reported condition is resolved.'],
  },
};

const MODE_LABELS = {
  'auto-restart-until-mergeable': '`--auto-restart-until-mergeable`',
  'auto-merge': '`--auto-merge`',
  watch: '`--watch`',
};

/**
 * Resolve a stop reason to its description, with a safe fallback so an unknown
 * or newly added reason is still reported (never silently swallowed).
 *
 * @param {string} reason
 * @returns {{reason: string, title: string, detail: string, nextSteps: string[], canComment: boolean, known: boolean}}
 */
/** Log line printed by reportAutomationStop, parsed back by lib/telegram/ci-stop-telegram.mjs (issue #4258). */
export const AUTOMATION_STOP_LOG_PREFIX = `🛑 ${AUTOMATION_STOPPED_MARKER} [`;
export const AUTOMATION_STOP_LOG_MESSAGE_PREFIX = '   Stop details: ';
export const formatAutomationStopLogLine = (reason, title) => `${AUTOMATION_STOP_LOG_PREFIX}${reason}]: ${title}`;

export const describeStopReason = reason => {
  const key = String(reason || 'unknown');
  const known = Object.prototype.hasOwnProperty.call(STOP_REASONS, key);
  const entry = known ? STOP_REASONS[key] : null;
  return {
    reason: key,
    title: entry?.title || `the automation stopped with reason \`${key}\``,
    detail: entry?.detail || 'No further automatic progress is possible in this state.',
    nextSteps: entry?.nextSteps || ['Review the working session log, resolve the reported condition, and re-run the command.'],
    canComment: entry?.canComment !== false,
    known,
  };
};

const bulletList = lines =>
  (lines || [])
    .filter(Boolean)
    .map(line => `- ${line}`)
    .join('\n');

/**
 * Build the "automation stopped" comment body.
 *
 * @param {Object} options
 * @param {string} options.reason internal stop reason
 * @param {string} [options.mode] which loop stopped
 * @param {string} [options.message] concrete message from the detector
 * @param {string[]} [options.details] extra evidence lines
 * @param {boolean|null} [options.logAttached] whether the failure log was attached (null: not attempted)
 * @returns {string} markdown comment body
 */
export const buildAutomationStopComment = ({ reason, mode = null, message = null, details = [], logAttached = null }) => {
  const description = describeStopReason(reason);
  const modeLabel = MODE_LABELS[mode] || (mode ? `\`${mode}\`` : 'This automation');
  const sections = [`## 🛑 ${AUTOMATION_STOPPED_MARKER}: ${description.title}`, '', `${modeLabel} stopped working on this pull request.`, '', `**Reason code:** \`${description.reason}\``];

  if (message) {
    sections.push('', `**What happened:** ${message}`);
  }
  sections.push('', description.detail);

  const evidence = (details || []).filter(Boolean);
  if (evidence.length > 0) {
    sections.push('', '**Details:**', bulletList(evidence));
  }

  sections.push('', '**What to do next:**', bulletList(describeLogStep(description.nextSteps, logAttached)));
  sections.push('', '---', `*Reported automatically by hive-mind (${mode || 'automation'}).*`);

  return sections.join('\n');
};

/**
 * Build the comment posted when the pull request is ready but `--auto-merge`
 * is blocked by the state of the linked issue, or (issue #2306) because its
 * description does not close every required issue.
 *
 * Issue #2144: a closed issue must never stop the loop from making the pull
 * request mergeable — it only blocks the *automatic* merge, and then the user
 * is asked to reopen the issue or merge manually.
 *
 * @param {Object} options
 * @param {Array<{reason: string, message: string, resolution?: string, details?: string[]}>} options.blockers
 * @param {number|string|null} [options.issueNumber]
 * @returns {string} markdown comment body
 */
export const buildAutoMergeBlockedComment = ({ blockers = [], issueNumber = null, prNumber = null, checkedHeadSha = null }) => {
  const completionReasons = ['incomplete_issue_requirements', 'issue_completion_verification_failed'];
  const reasons = blockers.filter(Boolean);
  const closure = reasons.find(blocker => blocker.reason === 'issue_closed');
  const ready = reasons.length === 1;
  const heading = ready ? 'this pull request is ready' : 'resolve the blockers below';
  const sections = [`## ⚠️ ${AUTO_MERGE_BLOCKED_MARKER}: ${closure && ready ? heading : 'resolve the blockers below'}`, '', 'Auto-merge is on hold. Provider readiness alone does not satisfy merge policy. The pull request and branch remain available for review.'];
  if (reasons.some(blocker => blocker.reason === 'merge_prerequisite' || blocker.reason === 'merge_prerequisite_unverified')) {
    const target = [issueNumber && 'Issue #' + issueNumber, prNumber && 'PR #' + prNumber].filter(Boolean).join(' · ');
    const checked = /^[a-f0-9]{40,64}$/u.test(checkedHeadSha) ? 'Provider checks completed for `' + checkedHeadSha + '`.' : 'Result verification is unconfirmed.';
    sections.push('', target, checked, 'The solve wrapper reports an incomplete auto-merge with exit code 1.');
  }
  for (const blocker of reasons) {
    const label = String(blocker.message)
      .split(/\r?\n/)[0]
      .replace(/[*_`<>[\]\\]/g, '')
      .trim();
    sections.push('', `- **${label}** (\`${blocker.reason}\`)`);
    const completion = completionReasons.includes(blocker.reason);
    let remaining = 40000;
    for (const detail of blocker.details || []) {
      const text = completion ? evidenceText(String(detail).replace(/\*\*/g, ''), 640) : String(detail).replace(/\s+/g, ' ').trim();
      if (completion && (remaining -= text.length + 5) < 0) {
        sections.push('  - Additional criteria omitted. Review the full requirements report and issue feedback.');
        break;
      }
      sections.push(`  - ${text}`);
    }
    if (!completion && blocker !== closure && blocker.resolution) {
      sections.push(`  - ➡️ ${blocker.resolution}`);
    }
  }

  if (closure) {
    const target = issueNumber ? `issue #${issueNumber}` : 'the linked issue';
    sections.push('', ready ? `If this work is still wanted, you can merge this pull request manually. To retry automatic merging, reopen ${target} and rerun solve.` : `Reopen ${target} if this work is still wanted. Resolve the other blockers before retrying.`);
    return sections.join('\n');
  }

  // Issue #2306: the next steps depend on what holds the merge back.
  // Issue #2395: an unverified issue link is fixed in the description too.
  // Issue #2335: so are links GitHub does not recognize or could not confirm.
  const descriptionReasons = ['missing_closing_references', 'issue_link_unverified', 'unverified_issue_links', 'issue_link_verification_failed'];
  // Issue #2406: unfinished or unverified issue requirements are work, not a link to repair.
  const nextSteps = [];
  if (reasons.some(blocker => blocker.reason === 'issue_completion_verification_failed')) {
    nextSteps.push('Check access to issue comments, inline comments and reviews, then repeat verification.');
  }
  if (reasons.some(blocker => blocker.reason === 'incomplete_issue_requirements')) {
    nextSteps.push('Complete every issue requirement listed above in this pull request, refresh the requirements report in its description with evidence for the current commit, and re-run the command.');
  }
  if (reasons.some(blocker => descriptionReasons.includes(blocker.reason))) {
    nextSteps.push('Add the missing closing references to the pull request description or verify existing links, then re-run the command.');
  }
  for (const blocker of reasons) {
    if (!blocker.resolution && ['merge_prerequisite', 'merge_prerequisite_unverified'].includes(blocker.reason)) nextSteps.push(...describeStopReason(blocker.reason).nextSteps);
  }
  if (nextSteps.length) sections.push('', '**What to do next:**', bulletList(nextSteps));
  sections.push('', '---', '*Reported automatically by hive-mind with the --auto-merge flag.*');

  return sections.join('\n');
};

/**
 * Post a stop report to the pull request (or issue), deduplicated per reason.
 *
 * Never throws: a failed comment must not mask the stop itself.
 *
 * @param {Object} options
 * @param {Function} options.$ command-stream tagged template
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number|string} options.targetNumber pull request (or issue) number
 * @param {string} options.reason
 * @param {string} [options.mode]
 * @param {string} [options.message]
 * @param {string[]} [options.details]
 * @param {boolean} [options.verbose]
 * @param {Function} [options.log]
 * @param {string} [options.body] pre-built body (skips buildAutomationStopComment)
 * @param {string} [options.signature] pre-built dedup signature
 * @param {string} [options.noticeAuthor] restrict duplicate detection to the reporting account
 * @param {boolean|null} [options.logAttached] whether the failure log was attached (null: not attempted)
 * @param {boolean|null} [options.failureReported] whether a "Solution Draft Failed" comment for this session reached the target (issue #4087)
 * @returns {Promise<{posted: boolean, reason: string, skipped?: string, error?: string}>}
 */
export const reportAutomationStop = async ({ $, owner, repo, targetNumber, reason, mode = null, message = null, details = [], verbose = false, log = null, body = null, signature = null, verifyReceipt = false, noticeAuthor = null, logAttached = null, failureReported = null }) => {
  const description = describeStopReason(reason);
  const write = async text => {
    if (typeof log === 'function') await log(text);
  };
  // Issue #4258: one parseable line per stop, so the Telegram completion message
  // can replay CI stops (see lib/telegram/ci-stop-telegram.mjs) from the captured log.
  await write(formatAutomationStopLogLine(description.reason, description.title));
  if (message) await write(`${AUTOMATION_STOP_LOG_MESSAGE_PREFIX}${String(message).split('\n')[0]}`);

  if (!$ || !owner || !repo || !targetNumber) {
    return { posted: false, reason: description.reason, skipped: 'missing_target' };
  }

  if (!description.canComment) {
    await write(`   ℹ️  Not posting a stop comment: ${description.title}`);
    return { posted: false, reason: description.reason, skipped: 'target_unavailable' };
  }

  // Issue #4087: one failure, one comment.
  if (isStopAlreadyReportedByFailureComment(description.reason, failureReported)) {
    await write(`   ℹ️  Not posting a stop comment: the "${SOLUTION_DRAFT_FAILED_MARKER}" comment on #${targetNumber} already reports this failure`);
    return { posted: false, reason: description.reason, skipped: 'failure_already_reported' };
  }

  const commentBody = body || buildAutomationStopComment({ reason, mode, message, details, logAttached });
  const dedupSignature = signature || `${AUTOMATION_STOPPED_MARKER}: ${description.title}`;

  try {
    const { checkForExistingComment } = await import('../github/merge/auto-merge-helpers.mjs');
    const alreadyPosted = !verifyReceipt && (await checkForExistingComment(owner, repo, targetNumber, dedupSignature, verbose, undefined, noticeAuthor));
    if (alreadyPosted) {
      await write(`   ℹ️  Stop reason already reported on #${targetNumber} (${description.reason})`);
      return { posted: false, reason: description.reason, skipped: 'duplicate' };
    }

    const result = await postTrackedComment({ $, owner, repo, targetNumber, verifyReceipt, body: commentBody });
    if (!result.ok) {
      await write(`   ⚠️  Could not post stop reason comment on #${targetNumber}: ${result.stderr?.toString() || 'unknown error'}`);
      return { posted: false, reason: description.reason, error: result.stderr?.toString() || 'post_failed' };
    }

    await write(`   💬 Posted stop reason to #${targetNumber}: ${description.title}`);
    return { posted: true, reason: description.reason };
  } catch (error) {
    await write(`   ⚠️  Could not post stop reason comment on #${targetNumber}: ${error.message}`);
    return { posted: false, reason: description.reason, error: error.message };
  }
};

export default {
  STOP_REASONS,
  describeStopReason,
  buildAutomationStopComment,
  buildAutoMergeBlockedComment,
  reportAutomationStop,
  isStopAlreadyReportedByFailureComment,
  SESSION_FAILURE_STOP_REASONS,
};
