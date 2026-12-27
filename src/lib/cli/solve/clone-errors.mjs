/**
 * Clone failure classification and partial-clone cleanup for the solve command.
 *
 * Extracted from lib/github/repositories/repository.mjs, which had grown past the 1350-line
 * warning threshold that scripts/check-file-line-limits.sh enforces (issue
 * #1593, surfaced again by issue #2198). These two helpers are pure decision
 * logic with no dependency on the repository-setup flow around them, so they
 * are the natural seam.
 *
 * Both names stay re-exported from lib/github/repositories/repository.mjs so existing
 * importers - and tests/anonymous-clone-auth-2192.test.mjs,
 * tests/test-issue-1957-incomplete-clone.mjs - are unaffected.
 */

import { preservePartialClone } from '../../git/fresh-clone.mjs';

import { describeTransientError } from '../../runtime/errors/transient-errors.mjs';
import { isENOSPC } from '../../../lib.mjs';
// Issue #2192: GitHub throttles *anonymous* git downloads; the wording overlaps
// the permission, not-found and rate-limit cases, so it is checked before them.
import { isAnonymousDownloadLimit } from '../../github/repositories/git-auth-transport.mjs';

// Classify git clone errors to determine if they are retryable
export const classifyCloneError = errorOutput => {
  const output = errorOutput.toLowerCase();
  // Issue #1211: ENOSPC (disk full) errors - NOT retryable, requires user action
  if (isENOSPC(errorOutput) || output.includes('no space left on device') || (output.includes('unable to write file') && output.includes('error')) || output.includes('errno -28')) {
    return { type: 'ENOSPC', retryable: false, description: 'No space left on device' };
  }

  // Issue #2192: GitHub refusing an *unauthenticated* download. Retryable, but
  // waiting is not the remedy — the clone has to be authenticated. Checked
  // before PERMISSION/NOT_FOUND/RATE_LIMIT because GitHub's wording ("limiting",
  // "retry later or authenticate") overlaps all three.
  if (isAnonymousDownloadLimit(errorOutput)) {
    return { type: 'ANONYMOUS_RATE_LIMIT', retryable: true, description: 'GitHub is limiting unauthenticated downloads (this clone was not authenticated)' };
  }

  // Rate limiting - retryable with backoff
  if (output.includes('rate limit') || output.includes('too many requests') || /\b(?:error:|http) 429\b/.test(output)) {
    return { type: 'RATE_LIMIT', retryable: true, description: 'Rate limit exceeded' };
  }

  if (/certificate (?:problem|verification failed|has expired)|ssl peer certificate|host key verification failed/.test(output)) {
    return { type: 'CERTIFICATE', retryable: false, description: 'Certificate or host key verification failed' };
  }

  // Authentication/permission errors - not retryable
  if (/\b(?:error:|http) 40[13]\b/.test(output) || output.includes('authentication failed') || output.includes('permission denied')) {
    return { type: 'PERMISSION', retryable: false, description: 'Authentication or permission error' };
  }
  // Repository not found - not retryable
  if (/\b(?:error:|http) 404\b/.test(output) || (output.includes('not found') && !output.includes('host not found'))) {
    return { type: 'NOT_FOUND', retryable: false, description: 'Repository not found' };
  }

  // A clone only reads from GitHub. Its caller clears the partial checkout
  // before retrying, including when gh received a truncated reply.
  const failure = describeTransientError(errorOutput, { truncatedReplyIsTransient: true });
  if (failure.category === 'github-server' || /error: 50[0234]\b/.test(output)) {
    return { type: 'TRANSIENT', retryable: true, description: 'GitHub server error' };
  }
  if (failure.transient) {
    return { type: 'NETWORK', retryable: true, description: 'Network connectivity issue (interrupted transfer)' };
  }
  // Default to retryable for unknown errors
  return { type: 'UNKNOWN', retryable: true, description: 'Unknown error' };
};

// Keep the public helper for #1957 callers. Leave a clean path while
// preserving any prior files outside it, just as the solver does.
export const cleanPartialClone = preservePartialClone;
