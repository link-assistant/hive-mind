#!/usr/bin/env node
import { currentHost, conversationPath } from '../../git-hosting/context.mjs';

/**
 * The two comment operations a working session performs on its own pull request:
 * reading back whether the AI tool published anything, and saying out loud when
 * the session produced nothing.
 *
 * Both lived in `src/lib/github/solve/results.mjs` until issue #2247 pushed that file
 * over the 1350-line early-warning threshold of
 * `scripts/check-file-line-limits.sh` (issue #1593, enforced by
 * tests/extracted-modules-2198.test.mjs). Extracting them follows the #2198
 * precedent and has the same side benefit: neither function closes over its
 * former module's private `$`/`log` bindings any more, so both are reachable
 * from a test without starting a solver session.
 *
 * @module solve.session-comments
 */

import { networkFailure } from '../../network/policy.mjs';
import { retryNetwork } from '../../network/retry.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs';
import { reportError } from '../../telemetry/sentry.mjs';
import { isToolGeneratedComment, isToolTrackedCommentId, NO_CHANGES_PRODUCED_MARKER, postTrackedComment, TOOL_GENERATED_COMMENT_MARKERS } from '../comments/tool-comments.mjs';

const noopLog = async () => {};

/** The login GitHub shows on comments made with an Actions `GITHUB_TOKEN`. */
export const GITHUB_ACTIONS_BOT_LOGIN = 'github-actions[bot]';

/**
 * Issue #3330: the logins comments of this token appear under.
 *
 * `gh api user` answers 403 "Resource not accessible by integration" for an
 * installation token (the workflow's `GITHUB_TOKEN`, a GitHub App token), so
 * the token's identity is then read from GraphQL `viewer` - `<app-slug>[bot]`
 * for an app - and, inside GitHub Actions, falls back to `github-actions[bot]`.
 * A bot login may be reported without its `[bot]` suffix, so both are matched.
 *
 * @returns {Promise<string[]|null>} null when no identity could be determined
 */
export const resolveCommentAuthorLogins = async ({ $, log = noopLog, env = process.env, userResult }) => {
  const probe = quietProbe($, { signal: AbortSignal.timeout(10000) });
  const read = async run => {
    try {
      const result = await run;
      const login = result?.code === 0 ? (result.stdout ?? '').toString().trim() : '';
      return login !== 'null' && /^[^\s{}"<>]+$/u.test(login) ? login : '';
    } catch {
      return '';
    }
  };
  const user = await read(userResult ?? probe`gh api user --jq .login`);
  if (user) return [user];
  if (currentHost().name !== 'github') return null;
  const viewer = await read(probe`gh api graphql -f ${'query=query { viewer { login } }'} --jq .data.viewer.login`);
  if (viewer) {
    await log(`🔎 /user is not readable with this token; using its GraphQL identity '${viewer}'`, { verbose: true });
    return viewer.endsWith('[bot]') ? [viewer] : [viewer, `${viewer}[bot]`];
  }
  if (env?.GITHUB_ACTIONS === 'true') {
    await log(`🔎 /user is not readable with this token; assuming the Actions token identity '${GITHUB_ACTIONS_BOT_LOGIN}'`, { verbose: true });
    return [GITHUB_ACTIONS_BOT_LOGIN];
  }
  return null;
};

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

/**
 * Check if new comments were created by the AI during the session.
 * This is used by --auto-attach-solution-summary to determine if the AI
 * already provided feedback.
 *
 * Issue #1263: Support for --attach-solution-summary and --auto-attach-solution-summary
 * Issue #1625: Filter out comments produced by solve.mjs itself (session start,
 * log upload, auto-restart, etc.) so they do not falsely count as AI-authored.
 *
 * @param {Object} options
 * @param {Date} options.sessionStartTime - The timestamp when this solve work session started
 * @param {string} options.owner - Repository owner
 * @param {string} options.repo - Repository name
 * @param {number} options.prNumber - Pull request number (null if working on issue only)
 * @param {number} options.issueNumber - Issue number
 * @param {Function} options.$ - command-stream helper
 * @param {Function} [options.log]
 * @param {(boolean|null)} [options.unknownAs=null] - returned for incomplete reads.
 * @returns {Promise<(boolean|null)>} - True if AI created comments during the session
 */
export const checkForAiCreatedComments = async ({ sessionStartTime, owner, repo, prNumber, issueNumber, $, log = noopLog, unknownAs = null, env = process.env }) => {
  let unreadable = false;
  const readList = async (run, what, submitted = false) => {
    try {
      return await readCommentPages($, run, submitted);
    } catch (error) {
      unreadable = true;
      const reason = networkFailure(error).code;
      await log(`⚠️  Could not read ${what} (${reason}, exit ${Number.isInteger(error.exit) ? error.exit : 'unknown'})`, { verbose: true });
      return null;
    }
  };
  try {
    // The token's GitHub login(s); #3330: `/user` is forbidden for installation tokens.
    const logins = await resolveCommentAuthorLogins({ $, log, env });
    if (!logins) {
      await log('⚠️  Could not determine which GitHub account this token comments as', { verbose: true });
      return unknownAs; // Cannot determine, default to not attaching
    }
    const currentUser = logins[0];

    await log(`🔎 Checking comments by '${currentUser}' after session start ${sessionStartTime.toISOString()} (PR #${prNumber ?? 'none'}, issue #${issueNumber ?? 'none'})`, { verbose: true });
    // Issue #1625: A comment counts as an "AI comment" only if it was posted
    // by the current user AFTER sessionStartTime AND solve.mjs did NOT post it
    // itself. We identify tool-posted comments in two ways, in order:
    //   1. Primary: comment ID is in the in-memory tracked set populated by
    //      every solve.mjs posting site (postTrackedComment / trackToolCommentId).
    //      This is robust to comment-body changes.
    //   2. Fallback: comment body matches a known TOOL_GENERATED_COMMENT_MARKERS
    //      marker. This catches comments whose IDs weren't captured — for
    //      example, on resumed sessions where the posting happened in an
    //      earlier process, or legacy code paths that predate tracking.
    // Review-type inline comments cannot be posted by solve.mjs, so they are
    // treated as AI-authored by default.
    const filterNewAiComments = (comments, kind) => {
      const filtered = [];
      const skippedCounts = {};
      const skippedByIdCount = { n: 0 };
      for (const comment of comments) {
        if (!comment || !comment.user || !logins.includes(comment.user.login)) continue;
        if (!(new Date(comment.created_at) > sessionStartTime)) continue;
        const isReview = kind === 'review';
        if (!isReview) {
          if (isToolTrackedCommentId(comment.id)) {
            skippedByIdCount.n += 1;
            continue;
          }
          if (isToolGeneratedComment(comment.body)) {
            const markerMatch = TOOL_GENERATED_COMMENT_MARKERS.find(m => (comment.body || '').includes(m)) || 'unknown';
            skippedCounts[markerMatch] = (skippedCounts[markerMatch] || 0) + 1;
            continue;
          }
        }
        filtered.push(comment);
      }
      if (skippedByIdCount.n > 0) {
        log(`   ⏭️  Skipped ${kind} tool-tracked comment IDs: ${skippedByIdCount.n}`, { verbose: true }).catch(() => {});
      }
      if (Object.keys(skippedCounts).length > 0) {
        const summary = Object.entries(skippedCounts)
          .map(([m, c]) => `${m}=${c}`)
          .join(', ');
        log(`   ⏭️  Skipped ${kind} tool-generated comments (marker fallback): ${summary}`, { verbose: true }).catch(() => {});
      }
      return filtered;
    };

    // Check comments on the PR first (if we have a PR)
    if (prNumber) {
      // Check PR conversation comments
      const prComments = await readList(probe => probe`gh api ${conversationPath(owner, repo, prNumber)} --paginate --slurp`, `PR #${prNumber} comments`);
      if (prComments) {
        const newPrComments = filterNewAiComments(prComments, 'pr');
        await log(`   📨 PR conversation comments after session start by '${currentUser}' (excluding tool-generated): ${newPrComments.length}`, { verbose: true });
        if (newPrComments.length > 0) {
          return true;
        }
      }
      // Check PR review comments (inline code comments)
      const reviewComments = await readList(probe => probe`gh api repos/${owner}/${repo}/pulls/${prNumber}/comments --paginate --slurp`, `PR #${prNumber} review comments`);
      if (reviewComments) {
        const newReviewComments = filterNewAiComments(reviewComments, 'review');
        await log(`   📝 PR review (inline) comments after session start by '${currentUser}': ${newReviewComments.length}`, { verbose: true });
        if (newReviewComments.length > 0) {
          return true;
        }
      }
      // Issue #3215: a submitted review (with or without inline comments) is a
      // comment too. Reviews carry `submitted_at`; pending ones have none.
      const reviews = await readList(probe => probe`gh api repos/${owner}/${repo}/pulls/${prNumber}/reviews --paginate --slurp`, `PR #${prNumber} reviews`, true);
      if (reviews) {
        const newReviews = filterNewAiComments(
          reviews.filter(review => review?.submitted_at).map(review => ({ ...review, created_at: review.submitted_at })),
          'review'
        );
        await log(`   📝 PR reviews after session start by '${currentUser}': ${newReviews.length}`, { verbose: true });
        if (newReviews.length > 0) {
          return true;
        }
      }
    }

    // Check issue comments (if different from PR number or no PR)
    if (issueNumber && (currentHost().name !== 'github' || issueNumber !== prNumber)) {
      const issueComments = await readList(probe => probe`gh api repos/${owner}/${repo}/issues/${issueNumber}/comments --paginate --slurp`, `issue #${issueNumber} comments`);
      if (issueComments) {
        const newIssueComments = filterNewAiComments(issueComments, 'issue');
        await log(`   📨 Issue comments after session start by '${currentUser}' (excluding tool-generated): ${newIssueComments.length}`, { verbose: true });
        if (newIssueComments.length > 0) {
          return true;
        }
      }
    }
    return unreadable ? unknownAs : false;
  } catch (error) {
    // On error, default to not attaching (safer choice)
    await log(`⚠️  Could not check for AI comments: ${networkFailure(error).code}`, { verbose: true });
    return unknownAs;
  }
};

/**
 * Issue #2247 (H2): say out loud that the session produced nothing.
 *
 * A pull request left in draft with no explanation looks like a crashed run. The
 * comment states the measured diff and what the reader is expected to do, so the
 * draft status is a reported decision rather than a symptom.
 *
 * @param {Object} options
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number|string} options.prNumber
 * @param {Object|null} [options.changeStats] - from `getPullRequestChangeStats`
 * @param {Function} options.$
 * @param {Function} [options.log]
 * @returns {Promise<boolean>} true when the comment was posted
 */
/**
 * Issue #2492: only the net diff is measured, so the text does not claim that
 * nothing was committed (reverted commits also leave an empty diff), that the PR
 * "stays" a draft (it may already be ready), or that the log is "above" (it is
 * uploaded after this comment, or not at all without --attach-logs).
 */
export const buildNoChangesProducedComment = (changeStats = null) => `⚠️ **${NO_CHANGES_PRODUCED_MARKER}**

The pull request has an empty diff against its base branch${changeStats && changeStats.placeholderOnly ? ' (only the solver placeholder file is present)' : ''}, so it was not marked ready for review. Check the session log for why, then rerun the solver or continue manually.`;

export const postNoChangesProducedComment = async ({ owner, repo, prNumber, changeStats = null, $: command, log: logger = noopLog }) => {
  const body = buildNoChangesProducedComment(changeStats);

  try {
    const { ok, commentId, stderr } = await postTrackedComment({ $: command, owner, repo, targetNumber: prNumber, body });
    if (ok) {
      await logger(`  💬 Posted: ${NO_CHANGES_PRODUCED_MARKER} comment${commentId ? ` (id=${commentId})` : ''}`);
      return true;
    }
    await logger(`  ⚠️  Could not post the empty-diff notice: ${stderr || 'unknown error'}`, { level: 'warning' });
    return false;
  } catch (error) {
    reportError(error, { context: 'post_no_changes_comment', owner, repo, prNumber, operation: 'create_pr_comment' });
    await logger(`  ⚠️  Could not post the empty-diff notice: ${error.message}`, { level: 'warning' });
    return false;
  }
};

export default {
  buildNoChangesProducedComment,
  checkForAiCreatedComments,
  GITHUB_ACTIONS_BOT_LOGIN,
  postNoChangesProducedComment,
  resolveCommentAuthorLogins,
};
