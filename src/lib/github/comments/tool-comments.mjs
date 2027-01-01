#!/usr/bin/env node
import { reportGitHubDelivery } from '../../sessions/delivery.mjs';
import { hasNetworkEof } from '../../runtime/errors/transient-errors.mjs';
import { retryNetwork } from '../../network/retry.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs';
import { isCommentByCurrentIdentity, resolveCommentAuthorLogins } from '../auth/identity.mjs';
import { conversationPath, currentHost } from '../../git-hosting/context.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';

/**
 * Centralized definitions for GitHub comments posted by solve.mjs itself
 * (session bookkeeping, log uploads, auto-restart notices, etc.) — as
 * opposed to comments posted by the AI agent via its own tool calls.
 *
 * Issue #1625: --auto-attach-solution-summary was broken because the tool's
 * own "AI Work Session Started" / "Solution Draft Log" / "Ready to merge"
 * comments counted as AI-authored comments, so the summary was always
 * suppressed even when the AI session produced zero comments of its own.
 *
 * This module is the single source of truth for the marker strings embedded
 * in those comments. Posting sites use these constants to *build* comment
 * bodies; the summary filter uses the same constants to *detect* them. If a
 * marker needs to change, changing it here updates both sides — no more
 * duplicate literals drifting apart.
 *
 * It also provides in-memory tracking: any comment posted by solve.mjs can
 * be registered by its numeric GitHub comment ID, and checkForAiCreatedComments
 * uses that set as the *primary* filter (marker matching is the fallback for
 * comments whose IDs were not captured, e.g. when `gh pr comment` didn't
 * return JSON).
 */

// ----------------------------------------------------------------------------
// Marker constants — single source of truth for comment header/keyphrase text.
// Each constant is the exact substring that both (a) appears in the posted
// comment body and (b) is searched for when filtering out tool-generated
// comments. Do NOT duplicate these literals elsewhere.
// ----------------------------------------------------------------------------

// lib/cli/solve/session.mjs — startWorkSession() / endWorkSession()
export const AI_WORK_SESSION_STARTED_MARKER = 'AI Work Session Started';
export const AI_WORK_SESSION_COMPLETED_MARKER = 'AI Work Session Completed';
export const AI_WORK_SESSION_RESUMED_MARKER = 'AI Work Session Resumed';

// lib/cli/solve/session.mjs — auto-resume / auto-restart on limit reset
export const AUTO_RESUME_ON_LIMIT_RESET_MARKER = 'Auto Resume (on limit reset)';
export const AUTO_RESTART_ON_LIMIT_RESET_MARKER = 'Auto Restart (on limit reset)';

// lib/github/index.mjs — attachLogToGitHub() success / resumed / truncated log comments
export const SOLUTION_DRAFT_LOG_MARKER = 'Solution Draft Log';

// lib/github/solve/watch.mjs / lib/github/merge/auto-merge.mjs — auto-restart notifications
export const AUTO_RESTART_MARKER = 'Auto-restart';
export const AUTO_RESTART_UNTIL_MERGEABLE_LOG_MARKER = 'Auto-restart-until-mergeable Log';

// lib/github/merge/auto-merge.mjs — "ready to merge" status comments
export const READY_TO_MERGE_MARKER = 'Ready to merge';

// lib/github/merge/auto-merge.mjs — external review quota/credit stop comments
export const READY_FOR_REVIEW_MARKER = 'Ready for review';

// lib/github/merge/auto-merge.mjs — "auto-merged successfully" status comments
export const AUTO_MERGED_MARKER = 'Auto-merged';

// lib/github/merge/auto-merge.mjs — billing-limit notification (spending cap / free tier)
export const BILLING_LIMIT_MARKER = 'GitHub Actions Billing Limit';

// lib/github/merge/auto-merge.mjs — cancelled/stale CI needs manual review
export const CANCELLED_CI_REVIEW_MARKER = 'Cancelled CI/CD Requires Review';

// lib/github/merge/auto-merge-stuck-ci.mjs — Issue #4048: CI signals have disagreed
// for a long time (out-of-band failures, runs stuck in queued after a GitHub
// incident). Posted once per HEAD commit so a human sees why the pull request
// is not announced as ready to merge.
export const CI_WAIT_STUCK_MARKER = 'CI wait is stuck';

// lib/automation/automation-stop-reporting.mjs — Issue #2144: every automation stop is
// announced on GitHub with the exact reason. Before this, watch mode and
// auto-restart-until-mergeable exited silently on terminal states and tool
// failures, leaving the pull request with no explanation at all.
export const AUTOMATION_STOPPED_MARKER = 'Automation stopped';

// lib/automation/automation-stop-reporting.mjs — Issue #2144: the pull request is
// mergeable but `--auto-merge` cannot complete because the linked issue is
// closed or unavailable. The user is asked to reopen it or merge manually.
export const AUTO_MERGE_BLOCKED_MARKER = 'Auto-merge blocked';

// lib/github/solve/results.mjs — working session summary comments posted by
// --attach-solution-summary / --auto-attach-solution-summary at the end of
// every working session (top-level solve, auto-restart-until-mergeable
// iteration, or watch-mode iteration). Issue #1728: Renamed from
// "Solution summary" because not every working session is a solution draft —
// many are continuation/restart iterations that are part of an in-progress
// solution. Automation evidence is tracked separately so the visible heading
// can still be used by real AI-authored comments.
export const WORKING_SESSION_SUMMARY_MARKER = 'Working session summary';
// Issue #1813: the visible "Working session summary" heading is natural text
// that Codex can write in its own PR comment. Do not treat the heading alone as
// a tool-generated marker. New automated summaries include this hidden marker;
// legacy automated summaries are still recognized by the footer text below.
export const WORKING_SESSION_SUMMARY_AUTOMATION_MARKER = '<!-- hive-mind:working-session-summary -->';
export const WORKING_SESSION_SUMMARY_AUTOMATED_FOOTER = 'This summary was automatically extracted from the AI working session output.';

// lib/github/solve/results.mjs — Issue #2247: the session ended with an empty diff, so
// the pull request deliberately stays a draft and says why. Without this the
// only published signal was "solution draft verified" on a pull request that
// changed nothing.
export const NO_CHANGES_PRODUCED_MARKER = 'No changes were produced by this session';

// Issue #3211: posted when a run finished without changing anything (lib/github/comments/session-changes.mjs).
export const FINISHED_WITHOUT_CHANGES_MARKER = 'Finished without changes';

// Issue #3330: posted when what a run changed could not be measured, so its pull request keeps its state (lib/github/comments/session-changes.mjs).
export const SESSION_EFFECT_UNVERIFIED_MARKER = "Could not verify the session's effect";
// Issue #3332: GitHub rejected a push because the token cannot write workflows.
export const WORKFLOW_PUSH_REJECTED_MARKER = 'Workflow push rejected';
// Issue #3174: a closing reference the session removed is not re-added (lib/github/pulls/pr-issue-link-repair.mjs).
export const CLOSING_REFERENCES_LEFT_OUT_MARKER = 'Closing references left out';

// lib/github/comments/interactive-mode.mjs — hidden first line of every tool-use comment it posts or edits, so a process
// that did not post them still knows they are not feedback (issue #3469)
export const INTERACTIVE_MODE_COMMENT_MARKER = '<!-- hive-mind:interactive-mode -->';
export const withInteractiveModeMarker = body => (String(body).startsWith(INTERACTIVE_MODE_COMMENT_MARKER) ? body : `${INTERACTIVE_MODE_COMMENT_MARKER}\n${body}`);

// lib/github/index.mjs — fork contributor "Allow edits by maintainers" request
export const MAINTAINER_ACCESS_REQUEST_MARKER = 'Allow edits by maintainers';

// lib/github/solve/progress-monitoring.mjs — live-progress comment section markers.
// These are HTML comments so they don't render in the GitHub UI; they exist
// specifically to let the tool find its own comment later.
export const LIVE_PROGRESS_SECTION_START_MARKER = '<!-- LIVE-PROGRESS-START -->';
export const LIVE_PROGRESS_SECTION_END_MARKER = '<!-- LIVE-PROGRESS-END -->';

// lib/agents/tools/claude.mjs — "session force-killed due to stream timeout" notifications
export const SESSION_FORCE_KILLED_MARKER = 'Session Force-Killed';

// Recovery status is bookkeeping, including after a bot restart.
export const RECOVERY_LIFECYCLE_MARKER = '<!-- hive-mind:recovery-lifecycle -->';

// lib/github/repositories/repo-setup.mjs / lib/github/repositories/repository.mjs — issue comments posted
// when the target repository is empty / uninitialized so solving can't start.
export const REPOSITORY_INITIALIZATION_REQUIRED_MARKER = 'Repository Initialization Required';

// lib/github/comments/interactive-mode.mjs — interactive mode session comments
export const INTERACTIVE_SESSION_STARTED_MARKER = 'Interactive session started';
export const INTERACTIVE_SESSION_ENDED_MARKER = 'Interactive session ended';

// lib/github/index.mjs — closing footer present in every log upload comment variant
export const NOW_WORKING_SESSION_IS_ENDED_MARKER = 'Now working session is ended';

// Failure-path markers (lib/github/index.mjs error paths)
export const SOLUTION_DRAFT_FAILED_MARKER = 'Solution Draft Failed';
export const SOLUTION_DRAFT_FINISHED_WITH_ERRORS_MARKER = 'Solution Draft Finished with Errors';
export const USAGE_LIMIT_REACHED_MARKER = 'Usage Limit Reached';
// lib/github/index.mjs — Issue #2301: every attempt to upload the complete log failed.
// The comment says so (and why) instead of the pull request getting no comment at all.
export const LOG_UPLOAD_FAILED_MARKER = 'Log Upload Failed';

/**
 * Every marker that identifies a tool-posted comment. Derived from the
 * named constants above so that adding a new marker only requires adding
 * the constant and appending it here.
 */
export const TOOL_GENERATED_COMMENT_MARKERS = [
  '<!-- hive-mind:session-kill-notice -->',
  '<!-- hive-mind:solution-draft-log -->',
  'Auto Resume (verified access)',
  'Auto Restart (verified access)',
  RECOVERY_LIFECYCLE_MARKER,
  AI_WORK_SESSION_STARTED_MARKER,
  AI_WORK_SESSION_COMPLETED_MARKER,
  AI_WORK_SESSION_RESUMED_MARKER,
  AUTO_RESUME_ON_LIMIT_RESET_MARKER,
  AUTO_RESTART_ON_LIMIT_RESET_MARKER,
  SOLUTION_DRAFT_LOG_MARKER,
  AUTO_RESTART_MARKER,
  AUTO_RESTART_UNTIL_MERGEABLE_LOG_MARKER,
  READY_TO_MERGE_MARKER,
  READY_FOR_REVIEW_MARKER,
  AUTO_MERGED_MARKER,
  BILLING_LIMIT_MARKER,
  CANCELLED_CI_REVIEW_MARKER,
  AUTOMATION_STOPPED_MARKER,
  AUTO_MERGE_BLOCKED_MARKER,
  MAINTAINER_ACCESS_REQUEST_MARKER,
  LIVE_PROGRESS_SECTION_START_MARKER,
  LIVE_PROGRESS_SECTION_END_MARKER,
  SESSION_FORCE_KILLED_MARKER,
  REPOSITORY_INITIALIZATION_REQUIRED_MARKER,
  INTERACTIVE_SESSION_STARTED_MARKER,
  INTERACTIVE_SESSION_ENDED_MARKER,
  NOW_WORKING_SESSION_IS_ENDED_MARKER,
  SOLUTION_DRAFT_FAILED_MARKER,
  SOLUTION_DRAFT_FINISHED_WITH_ERRORS_MARKER,
  USAGE_LIMIT_REACHED_MARKER,
  LOG_UPLOAD_FAILED_MARKER,
  WORKING_SESSION_SUMMARY_AUTOMATION_MARKER,
  NO_CHANGES_PRODUCED_MARKER,
  FINISHED_WITHOUT_CHANGES_MARKER,
];
// The list above is at the print width; later markers are appended here.
TOOL_GENERATED_COMMENT_MARKERS.push('Hive Mind labels: [', 'Hive Mind repaired issue links: [', CI_WAIT_STUCK_MARKER, SESSION_EFFECT_UNVERIFIED_MARKER, WORKFLOW_PUSH_REJECTED_MARKER, CLOSING_REFERENCES_LEFT_OUT_MARKER, INTERACTIVE_MODE_COMMENT_MARKER);

/**
 * Markers that indicate the end of a working session. Used by
 * solve.auto-merge-helpers.checkForExistingComment to scope the
 * duplicate-search window to the current session only (Issue #1584).
 */
export const SESSION_ENDING_MARKERS = [NOW_WORKING_SESSION_IS_ENDED_MARKER, AI_WORK_SESSION_COMPLETED_MARKER];

/** Session footer markers also open a new deduplication window. */
export const AI_SESSION_ENDED_MONITORING_CONTINUES_MARKER = 'This AI session has ended. Monitoring of this pull request continues';
const LEGACY_MONITORING_CONTINUES_MARKER = 'This AI session has ended; monitoring of this pull request continues';
const MONITORING_ENDED_MARKER = 'Monitoring Ended';
SESSION_ENDING_MARKERS.push(AI_SESSION_ENDED_MONITORING_CONTINUES_MARKER, LEGACY_MONITORING_CONTINUES_MARKER, MONITORING_ENDED_MARKER);
TOOL_GENERATED_COMMENT_MARKERS.push(AI_SESSION_ENDED_MONITORING_CONTINUES_MARKER, LEGACY_MONITORING_CONTINUES_MARKER, MONITORING_ENDED_MARKER);

let monitoringActive = false;

export const markMonitoringStarted = () => {
  monitoringActive = true;
};

/** Whether monitoring of the pull request follows the AI session that is reporting now. */
export const monitoringFollowsSession = () => monitoringActive;

/** The watch loop (or its preflight) finished: later log comments end the working session. */
export const markMonitoringEnded = () => {
  monitoringActive = false;
};

/** Tests only. */
export const resetSessionFooterStateForTests = () => {
  monitoringActive = false;
};

/** The italic closing line of a log comment. */
export const buildSessionEndFooter = ({ monitoringContinues = false } = {}) => (monitoringContinues ? `*${AI_SESSION_ENDED_MONITORING_CONTINUES_MARKER}. Feel free to review and add feedback while checks are running.*` : `*${NOW_WORKING_SESSION_IS_ENDED_MARKER}, feel free to review and add any feedback on the solution draft.*`);

/**
 * Determine whether a GitHub comment body matches any known tool-generated
 * marker. Used as a fallback when a comment's ID was not captured by
 * in-memory tracking (see below).
 *
 * @param {string} body - The comment body
 * @returns {boolean} - True if the body contains a tool-generated marker
 */
export const isAutomatedWorkingSessionSummaryComment = body => {
  if (!body || typeof body !== 'string') return false;
  return body.includes(WORKING_SESSION_SUMMARY_AUTOMATION_MARKER) || (body.includes(`## ${WORKING_SESSION_SUMMARY_MARKER}`) && body.includes(WORKING_SESSION_SUMMARY_AUTOMATED_FOOTER));
};

export const isToolGeneratedComment = body => {
  if (!body || typeof body !== 'string') return false;
  return body.trimStart().startsWith('<!-- hive-mind:') || isAutomatedWorkingSessionSummaryComment(body) || TOOL_GENERATED_COMMENT_MARKERS.some(marker => body.includes(marker));
};

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// `## ✅ Ready to merge`, `## 🔄 Auto-restart 1/5`, `## :warning: Session Force-Killed (…)`: the status
// headings solve.mjs opens its own comments with - an icon, then a marker. Only such a heading counts, so a
// person quoting "Ready to merge", or titling a request "## Ready to merge?", is still feedback (issue #2406).
const headingMarkers = TOOL_GENERATED_COMMENT_MARKERS.filter(marker => !marker.startsWith('<!--'))
  .map(escapeRegExp)
  .join('|');
const TOOL_STATUS_HEADING = new RegExp(`^#{1,6} (?:\\S+ (?:${headingMarkers})|${escapeRegExp(CANCELLED_CI_REVIEW_MARKER)})(?=$|[\\s:(])`);
// `🤖 **AI Work Session Started**`, `⚠️ **Finished without changes**`, `⏳ **Usage Limit Reached - Waiting…**`:
// the bold first line of the session and outcome notices (issue #3469).
const TOOL_STATUS_BOLD_LEAD = new RegExp(`^(?:\\p{Extended_Pictographic}\\uFE0F?|:[a-z_]+:) \\*\\*(?:${headingMarkers})(?=\\*\\*|[\\s:(])`, 'u');

/** True when a comment opens with one of solve.mjs's own status headings, bold notices or hidden automation markers. */
export const isToolStatusComment = body => {
  if (!body || typeof body !== 'string') return false;
  const text = body.trimStart();
  // `<!-- hive-mind:closing-references-left-out owner/repo#1 -->` and the other tagged notices.
  if (text.startsWith('<!-- hive-mind:') || TOOL_GENERATED_COMMENT_MARKERS.some(marker => marker.startsWith('<!--') && text.startsWith(marker))) return true;
  const firstLine = text.split('\n', 1)[0].trim();
  return TOOL_STATUS_HEADING.test(firstLine) || TOOL_STATUS_BOLD_LEAD.test(firstLine);
};

// ----------------------------------------------------------------------------
// In-memory tracking of comments posted by solve.mjs during this session.
//
// Every tool-initiated comment-post helper should register its comment ID
// via trackToolCommentId(). checkForAiCreatedComments() then uses the set
// as the primary filter, falling back to marker-based detection for any
// comment whose ID was not captured.
//
// IDs are GitHub numeric comment IDs (from issue/PR/review comment APIs),
// coerced to strings for consistent Set membership. Review (inline) comments
// and conversation comments share the same ID namespace at the API layer,
// but we never mix them since solve.mjs only posts to conversation + issue
// endpoints — review comments are AI-only.
// ----------------------------------------------------------------------------

const trackedToolCommentIds = new Set();

/**
 * Register a comment ID as tool-generated. Safe to call with null/undefined
 * (e.g., when comment posting failed or the ID couldn't be extracted).
 * @param {string|number|null|undefined} commentId
 */
export const trackToolCommentId = commentId => {
  if (commentId === null || commentId === undefined) return;
  trackedToolCommentIds.add(String(commentId));
};

/**
 * Returns whether a given comment ID was posted by solve.mjs itself during
 * this session.
 * @param {string|number|null|undefined} commentId
 * @returns {boolean}
 */
export const isToolTrackedCommentId = commentId => {
  if (commentId === null || commentId === undefined) return false;
  return trackedToolCommentIds.has(String(commentId));
};

/**
 * Returns the set of tracked comment IDs (read-only snapshot).
 * Primarily for tests and diagnostics.
 * @returns {Set<string>}
 */
export const getTrackedToolCommentIds = () => new Set(trackedToolCommentIds);

/**
 * Reset tracking state. Primarily for tests; solve.mjs does not need to
 * call this between real sessions because each invocation is a fresh
 * process.
 */
export const resetTrackedToolCommentIds = () => {
  trackedToolCommentIds.clear();
  latestToolCommentByTarget.clear();
};

/**
 * Issue #2397: the latest tool-posted comment on each pull request or issue.
 *
 * On konard/vietnam-accomodation-search#76 one Codex failure produced three
 * "Solution Draft Failed" comments within five seconds: the failure path posted
 * one, then the exit-handler notifier, unaware of it, posted a second through
 * attachLogToGitHub and a third as its own fallback. Every comment goes through
 * postTrackedComment, so recording here lets any later safety net ask whether
 * the target already says the run failed.
 */
const latestToolCommentByTarget = new Map();

const toolCommentTargetKey = ({ owner, repo, targetNumber }) => `${String(owner || '').toLowerCase()}/${String(repo || '').toLowerCase()}#${targetNumber}`;

/**
 * Whether a comment body already tells the reader why the run failed:
 * "🚨 Solution Draft Failed", "🛑 Automation stopped: ..." or
 * "❌ Auto-restart N/N - limit reached". Each of these was followed by a
 * redundant "Solution Draft Failed ... Reason: <same reason>" comment from the
 * exit-handler notifier on konard/test-hello-world-019fb330-fa49-…#2.
 * @param {string} body
 * @returns {boolean}
 */
export const isFailureReportCommentBody = body => {
  const text = String(body || '');
  return text.includes(`🚨 ${SOLUTION_DRAFT_FAILED_MARKER}`) || isAutomationStopCommentBody(text);
};

/**
 * Whether a comment body ends the automation: "🛑 Automation stopped: ..." or
 * "❌ Auto-restart N/N - limit reached". Nothing restarts after it, so it
 * stays the run's failure report even when e.g. "✅ Ready to merge" follows
 * (konard/test-hello-world-019fb330-fa49-…#2, 2026-09-16).
 * @param {string} body
 * @returns {boolean}
 */
const isAutomationStopCommentBody = body => {
  const text = String(body || '');
  return text.includes(`## 🛑 ${AUTOMATION_STOPPED_MARKER}`) || /## ❌ Auto-restart \S+ - limit reached/.test(text);
};

/**
 * Record a comment posted on a target. Called by postTrackedComment.
 * @param {Object} params
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number|string} params.targetNumber
 * @param {string} params.body
 * @param {string|null} [params.commentId]
 */
export const recordToolCommentPosted = ({ owner, repo, targetNumber, body, commentId = null }) => {
  if (!owner || !repo || targetNumber === null || targetNumber === undefined) return;
  const key = toolCommentTargetKey({ owner, repo, targetNumber });
  const automationStopped = latestToolCommentByTarget.get(key)?.automationStopped === true || isAutomationStopCommentBody(body);
  latestToolCommentByTarget.set(key, { commentId, isFailureReport: isFailureReportCommentBody(body), automationStopped });
};

/**
 * Whether the failure was already reported on the target: the latest tool
 * comment is a failure report, or the automation-stop comment was posted.
 * @param {Object} params
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number|string} params.targetNumber
 * @returns {boolean}
 */
export const isFailureAlreadyReportedOnTarget = ({ owner, repo, targetNumber }) => {
  const latest = latestToolCommentByTarget.get(toolCommentTargetKey({ owner, repo, targetNumber }));
  return latest?.isFailureReport === true || latest?.automationStopped === true;
};

// Issue #3278: the bot's session monitor posts these comments too; a stalled
// `gh api` fails the post (handled like any gh error) instead of hanging it.
const GH_COMMENT_TIMEOUT_MS = 120_000;

/** gh's message when GitHub's response body was cut off mid-JSON. */
const isTruncatedGhResponse = text => /unexpected end of JSON input/i.test(String(text || ''));

// gh and the hosting adapters both wrap each page with --slurp. Only [[]] proves an empty single page.
export const readCommentPages = ($, run, submitted = false) =>
  retryNetwork(
    async remaining => {
      const result = await run(quietProbe($, { signal: AbortSignal.timeout(remaining) }));
      if (result.code !== 0) throw Object.assign(new Error('Comment read failed'), { cause: result, exit: result.code });
      return result;
    },
    {
      maxAttempts: 3,
      timeoutMs: 10000,
      read: result => {
        let pages;
        try {
          pages = JSON.parse(result.stdout.toString());
        } catch {
          throw new SyntaxError('Invalid comment response');
        }
        if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) throw new SyntaxError('Incomplete comment pages');
        const entries = pages.flat();
        // A successful command can still return an error envelope or
        // an incomplete page. Only a pending review legitimately has
        // no submission timestamp.
        for (const entry of entries) {
          if (submitted && entry?.state === 'PENDING' && entry.submitted_at == null) continue;
          const timestamp = submitted ? entry?.submitted_at : entry?.created_at;
          if (typeof entry?.user?.login !== 'string' || !entry.user.login.trim() || typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) throw new SyntaxError('Incomplete comment record');
        }
        return entries;
      },
    }
  );

const validCommentId = id => (typeof id === 'number' ? Number.isSafeInteger(id) && id > 0 : typeof id === 'string' && /^[1-9]\d*$/.test(id));
export const matchesReceipt = (row, body) => validCommentId(row?.id) && !row.errors && !row.error && !row.message && typeof row.body === 'string' && row.body.trim() === body.trim();

// Null permits a single retry of an absent, non-summary POST. Undefined
// means the readback is inconclusive and must never authorize a mutation.
const findPostedComment = async ({ $, apiPath, body, since, existingCommentId, until }) => {
  try {
    if (existingCommentId) {
      const read = await $({ mirror: false, signal: AbortSignal.timeout(GH_COMMENT_TIMEOUT_MS) })`gh api ${apiPath}`;
      if (read.code !== 0) return undefined;
      const row = JSON.parse(read.stdout.toString());
      return matchesReceipt(row, body) && String(row.id) === String(existingCommentId) ? String(row.id) : undefined;
    }
    const sinceIso = new Date(since - 60_000).toISOString();
    const comments = await readCommentPages($, probe => probe`gh api ${`${apiPath}?since=${sinceIso}&per_page=100`} --paginate --slurp`);
    if (comments.some(row => !validCommentId(row.id) || typeof row.body !== 'string' || row.errors || row.message)) return undefined;
    const matches = comments.filter(row => matchesReceipt(row, body));
    if (!matches.length) return null;
    const identity = await resolveCommentAuthorLogins({ $ });
    const current = matches.filter(row => isCommentByCurrentIdentity(row, identity) && Date.parse(row.created_at) >= since - 60_000 && Date.parse(row.created_at) <= Math.min(until ?? Infinity, Date.now() + 60_000));
    return current.length === 1 ? String(current[0].id) : undefined;
  } catch {
    return undefined;
  }
};

// A subsequent progress event can reconcile a lost creation receipt without
// replaying the mutation or selecting an unrelated comment by marker.
export async function recoverTrackedComment({ $, owner, repo, targetNumber, body, since }) {
  const { sanitizeForPublication } = await import('../../logging/sanitize/token-sanitization.mjs');
  const sanitizedBody = await sanitizeForPublication(body);
  const commentId = await findPostedComment({ $, apiPath: conversationPath(owner, repo, targetNumber), body: sanitizedBody, since });
  if (!commentId) return null;
  trackToolCommentId(commentId);
  recordToolCommentPosted({ owner, repo, targetNumber, body: sanitizedBody, commentId });
  return commentId;
}

/**
 * Post a GitHub comment on a PR or issue via `gh api` and return the
 * numeric comment ID (as string). The ID is also automatically tracked in
 * the in-memory set above.
 *
 * This is the preferred path for all tool-posted comments because `gh pr
 * comment` / `gh issue comment` only print the comment URL to stdout, and
 * extracting the numeric ID from a URL is brittle. `gh api POST` returns
 * full JSON, from which the ID is trivial to extract.
 *
 * Falls back to best-effort URL parsing if JSON parsing fails, so a single
 * API change cannot break the code path.
 *
 * @param {Object} options
 * @param {Function} options.$ - command-stream tagged template (required — we
 *   accept it as a parameter so this module has no top-level dependency on
 *   `command-stream`, keeping it cheap to import from tests)
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number|string} options.targetNumber - PR or issue number
 * @param {string} options.body
 * @returns {Promise<{ok: boolean, commentId: string|null, stderr?: string}>}
 */
export const postTrackedComment = async options => {
  let posted;
  try {
    posted = await sendTrackedComment(options);
    return posted;
  } finally {
    if (process.env.HIVE_MIND_PARENT_SESSION_ID) reportGitHubDelivery(posted?.ok);
  }
};
const sendTrackedComment = async ({ $, owner, repo, targetNumber, targetType = 'pull', body, commentId: existingCommentId = null, verifyReceipt = false, sanitizationOptions: _sanitizationOptions }) => {
  if (!$) {
    throw new Error('postTrackedComment requires a command-stream $ helper');
  }

  // Use `gh api` with stdin to avoid shell-quoting problems on multi-line
  // bodies and to get JSON back so we can extract the comment ID.
  // We use the /issues/<n>/comments endpoint because it works identically
  // for both PRs and issues (a PR is an issue at this endpoint).
  const updating = /^\d+$/.test(String(existingCommentId || ''));
  const apiPath = conversationPath(owner, repo, targetNumber, targetType, updating ? existingCommentId : null);
  const method = updating ? 'PATCH' : 'POST';
  const { sanitizeForPublication } = await import('../../logging/sanitize/token-sanitization.mjs');
  // This is the exact outbound mutation boundary. Dangerous local-output
  // bypasses and user-content carve-outs must not weaken GitHub publication.
  const sanitizedBody = await sanitizeForPublication(body);
  const payload = JSON.stringify({ body: sanitizedBody });

  // command-stream's options key is `stdin`, not `input` — unknown keys are
  // silently ignored, which previously left stdin inherited from the parent
  // and caused `gh api --input -` to POST an empty body. GitHub's edge
  // replied with HTTP 400 "Whoa there!" *before* the API layer ran. See
  // issue #1631.
  const startedAt = Date.now();
  const summary = !updating && sanitizedBody.includes(WORKING_SESSION_SUMMARY_AUTOMATION_MARKER);
  const requireReceipt = verifyReceipt || summary;
  let claim;
  if (summary && sanitizedBody.startsWith(WORKING_SESSION_SUMMARY_AUTOMATION_MARKER) && process.env.HIVE_MIND_PARENT_SESSION_ID) {
    try {
      const { claimSummary } = await import('../../../recovery/comments.mjs');
      claim = await claimSummary(currentHost().name, apiPath, sanitizedBody, startedAt);
    } catch {
      return { ok: false, commentId: null, uncertain: true, stderr: 'Summary checkpoint unavailable. Verify the existing conversation.' };
    }
    if (claim?.prior) {
      const { at, commentId } = claim.prior;
      // An interrupted creation can become visible later. Only reconcile
      // the original actor, target, body and creation window. Never resend.
      const id = await findPostedComment({ $, apiPath, body: sanitizedBody, since: at, until: at + GH_COMMENT_TIMEOUT_MS + 60000 });
      if (!id || (commentId != null && commentId !== id)) return { ok: false, commentId: null, uncertain: true, stderr: 'Prior summary receipt could not be verified. Inspect the existing conversation.' };
      if (commentId == null) await claim.confirm(id);
      trackToolCommentId(id);
      recordToolCommentPosted({ owner, repo, targetNumber, body: sanitizedBody, commentId: id });
      return { ok: true, commentId: id };
    }
  }
  let result;
  try {
    result = await $({ stdin: payload, mirror: false, signal: AbortSignal.timeout(GH_COMMENT_TIMEOUT_MS) })`gh api ${apiPath} -X ${method} --input -`;
  } catch (err) {
    if (!requireReceipt) return { ok: false, commentId: null, stderr: err && err.message ? err.message : String(err) };
    result = { code: 1, stderr: err?.message };
  }

  // A lost acknowledgement is not authorization for a second POST.
  if (requireReceipt) {
    let id;
    if (result.code === 0) {
      try {
        const row = JSON.parse(result.stdout.toString());
        if (matchesReceipt(row, sanitizedBody) && (!updating || String(row.id) === String(existingCommentId))) id = row.id;
      } catch {
        /* verify below */
      }
    }
    if (!validCommentId(id)) {
      id = await findPostedComment({ $, apiPath, body: sanitizedBody, since: startedAt, existingCommentId: updating ? existingCommentId : null });
      if (!id) {
        const eof = hasNetworkEof(result.stderr?.toString() || '');
        return { ok: false, commentId: null, uncertain: true, stderr: verifyReceipt ? 'Comment receipt could not be verified' + (eof ? ' (EOF)' : '') : 'Summary receipt could not be verified' };
      }
      result = { code: 0, stdout: JSON.stringify({ id }) };
    }
  }

  if (result.code !== 0) {
    const stderr = result.stderr?.toString() ? result.stderr.toString() : '';
    if (!isTruncatedGhResponse(`${stderr}\n${result.stdout?.toString() || ''}`)) return { ok: false, commentId: null, stderr };
    // Issue #2571: gh printed "unexpected end of JSON input" — GitHub's reply was
    // cut off, so the comment may or may not exist. Look before posting again,
    // so a lost reply neither drops the log link nor duplicates it.
    const existing = await findPostedComment({ $, apiPath, body: sanitizedBody, since: startedAt, existingCommentId: updating ? existingCommentId : null });
    if (existing === undefined) return { ok: false, commentId: null, stderr };
    if (existing === null) {
      try {
        result = await $({ stdin: payload, mirror: false, signal: AbortSignal.timeout(GH_COMMENT_TIMEOUT_MS) })`gh api ${apiPath} -X POST --input -`;
      } catch (err) {
        return { ok: false, commentId: null, stderr: err && err.message ? err.message : String(err) };
      }
      if (result.code !== 0) return { ok: false, commentId: null, stderr: result.stderr?.toString() || stderr };
    } else {
      result = { code: 0, stdout: JSON.stringify({ id: existing }) };
    }
  }

  const stdout = result.stdout?.toString() ? result.stdout.toString() : '';
  let commentId = null;
  try {
    const parsed = JSON.parse(stdout);
    if (parsed && parsed.id !== undefined && parsed.id !== null) {
      commentId = String(parsed.id);
    }
  } catch {
    // Fallback: match numeric id in the JSON text, or the issuecomment-<n>
    // fragment in the html_url, whichever shows up first.
    const match = stdout.match(/"id"\s*:\s*(\d+)|issuecomment-(\d+)/);
    if (match) commentId = match[1] || match[2] || null;
  }

  if (claim) await claim.confirm(commentId);
  trackToolCommentId(commentId);
  recordToolCommentPosted({ owner, repo, targetNumber, body: sanitizedBody, commentId });

  return { ok: true, commentId };
};

/**
 * Post a GitHub comment whose body is already written to a file on disk.
 * Used by attachLogToGitHub() where the comment body can be tens of KB
 * (entire execution log embedded in a <details>) — too large for inline
 * shell arguments and awkward to pipe as stdin JSON.
 *
 * Reads the file and posts via postTrackedComment() so the returned comment
 * ID is tracked exactly like any other tool-posted comment. Kept separate
 * from postTrackedComment so callers that already have a body string don't
 * pay for a tempfile round-trip.
 *
 * @param {Object} options
 * @param {Function} options.$ - command-stream tagged template
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number|string} options.targetNumber
 * @param {string} options.bodyFile - absolute path to the comment body file
 * @returns {Promise<{ok: boolean, commentId: string|null, stderr?: string}>}
 */
export const postTrackedCommentFromFile = async ({ $, owner, repo, targetNumber, targetType = 'pull', bodyFile, verifyReceipt = false }) => {
  if (!$) {
    throw new Error('postTrackedCommentFromFile requires a command-stream $ helper');
  }
  if (typeof globalThis.use === 'undefined') {
    await ensureUseM();
  }
  const fs = (await globalThis.use('fs')).promises;
  let body;
  try {
    body = await fs.readFile(bodyFile, 'utf8');
  } catch (err) {
    return { ok: false, commentId: null, stderr: err && err.message ? err.message : String(err) };
  }
  return postTrackedComment({ $, owner, repo, targetNumber, targetType, body, verifyReceipt });
};

/**
 * Issue #3684: the id of the first comment on an issue or PR that contains
 * `marker`, or null (also when the comments cannot be read), so a one-time
 * notice is posted only if an earlier run did not post it already.
 */
export const findCommentWithMarker = async ({ $, owner, repo, targetNumber, marker }) => {
  try {
    const result = await $({ signal: AbortSignal.timeout(GH_COMMENT_TIMEOUT_MS) })`gh api repos/${owner}/${repo}/issues/${targetNumber}/comments --paginate --jq ${`.[] | select(.body | contains(${JSON.stringify(marker)})) | .id`}`;
    if (result.code !== 0) return null;
    return (result.stdout?.toString() || '').split(/\s+/).find(id => /^\d+$/.test(id)) || null;
  } catch {
    return null;
  }
};
