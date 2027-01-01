import { REPOSITORY_INITIALIZATION_REQUIRED_MARKER, findCommentWithMarker, postTrackedComment } from '../comments/tool-comments.mjs';
import { completeGitOutput } from '../../git/verified-output.mjs';

export function isEmptyForkDenial(output) {
  return /\bHTTP 403\b/i.test(output) && /Empty repositories cannot be forked|contains no Git content/i.test(output);
}

export function repositoryEmpty(result) {
  if (!completeGitOutput(result)) return null;
  try {
    const { isEmpty } = JSON.parse(String(result.stdout));
    return typeof isEmpty === 'boolean' ? isEmpty : null;
  } catch {
    return null;
  }
}

// Check before forking, including on a fresh invocation of the same task.
// Only retry an empty-fork denial after observing a commit. Never replay a
// write whose response may have been lost.
export async function forkWithInitialCommit({ inspect, initialize, fork }) {
  let attempted = false;
  const ensureCommit = async empty => {
    if (empty === false) return true;
    if (empty !== true || attempted) return false;
    attempted = true;
    return (await initialize()) || (await inspect()) === false;
  };
  if ((await inspect()) === true && !(await ensureCommit(true))) return { blocked: 'repository_empty' };
  const result = await fork();
  if (!result.code || !isEmptyForkDenial(String(result.stderr) + String(result.stdout))) return { result };
  if (!(await ensureCommit(await inspect()))) return { blocked: 'empty_fork_403' };
  const retry = await fork();
  return retry.code && isEmptyForkDenial(String(retry.stderr) + String(retry.stdout)) ? { blocked: 'empty_fork_403' } : { result: retry };
}

/**
 * Try to post a comment on the issue informing the user about the empty repository.
 * This is a non-critical operation - errors are silently ignored.
 * When --auto-init-repository succeeds, no comment is posted (no action needed from the user).
 */
export async function tryCommentOnIssueAboutEmptyRepo({ issueUrl, owner, repo, log, formatAligned, $ }) {
  if (!issueUrl) return;

  try {
    const issueMatch = issueUrl.match(/\/issues\/(\d+)/);
    if (!issueMatch) return;

    const issueNumber = issueMatch[1];
    // Issue #3684: a repeated run does not ask a second time.
    const existingId = await findCommentWithMarker({ $, owner, repo, targetNumber: issueNumber, marker: REPOSITORY_INITIALIZATION_REQUIRED_MARKER });
    if (existingId) {
      await log(`${formatAligned('ℹ️', 'Comment exists:', `Issue #${issueNumber} already asks to initialize the repository (id=${existingId}); not posting again`)}`);
      return;
    }
    await log(`${formatAligned('💬', 'Creating comment:', 'Informing about empty repository...')}`);

    const commentBody = `## ⚠️ ${REPOSITORY_INITIALIZATION_REQUIRED_MARKER}

Hello! I attempted to work on this issue, but encountered a problem:

The repository has no commits, so GitHub cannot create a fork or branch. Please ask a maintainer with write access to make the first commit, for example by adding a README. Retry once that commit is visible on GitHub.

Thank you!`;

    const posted = await postTrackedComment({ $, owner, repo, targetNumber: issueNumber, targetType: 'issue', body: commentBody });
    if (posted.ok) {
      await log(`${formatAligned('✅', 'Comment created:', `Posted to issue #${issueNumber}${posted.commentId ? ` (id=${posted.commentId})` : ''}`)}`);
    } else {
      await log(`${formatAligned('⚠️', 'Note:', 'Could not post comment to issue (this is not critical)')}`);
    }
  } catch {
    // Silently ignore comment creation errors - not critical to the process
    await log(`${formatAligned('⚠️', 'Note:', 'Could not post comment to issue (this is not critical)')}`);
  }
}
