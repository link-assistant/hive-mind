/**
 * Clone failure classification and partial-clone cleanup for the solve command.
 *
 * Extracted from solve.repository.lib.mjs, which had grown past the 1350-line
 * warning threshold that scripts/check-file-line-limits.sh enforces (issue
 * #1593, surfaced again by issue #2198). These two helpers are pure decision
 * logic with no dependency on the repository-setup flow around them, so they
 * are the natural seam.
 *
 * Both names stay re-exported from solve.repository.lib.mjs so existing
 * importers - and tests/anonymous-clone-auth-2192.test.mjs,
 * tests/test-issue-1957-incomplete-clone.mjs - are unaffected.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { describeTransientError } from './transient-errors.lib.mjs';
import { isENOSPC } from './lib.mjs';
import { reportError } from './sentry.lib.mjs';
// Issue #2192: GitHub throttles *anonymous* git downloads; the wording overlaps
// the permission, not-found and rate-limit cases, so it is checked before them.
import { isAnonymousDownloadLimit } from './git-auth-transport.lib.mjs';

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

  // Authentication/permission errors - not retryable
  if (/\b(?:error:|http) 40[13]\b/.test(output) || output.includes('authentication failed') || output.includes('permission denied')) {
    return { type: 'PERMISSION', retryable: false, description: 'Authentication or permission error' };
  }
  // Repository not found - not retryable
  if (/\b(?:error:|http) 404\b/.test(output) || output.includes('not found') || output.includes('repository not found')) {
    return { type: 'NOT_FOUND', retryable: false, description: 'Repository not found' };
  }

  // Rate limiting - retryable with backoff
  if (output.includes('rate limit') || output.includes('too many requests') || output.includes('api rate limit exceeded')) {
    return { type: 'RATE_LIMIT', retryable: true, description: 'Rate limit exceeded' };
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

// Issue #1957: remove leftovers from an interrupted clone so a retry can start clean.
// We empty the directory in place (rather than removing it) because the path was
// created up-front by setupTempDirectory and may be the configured working directory.
export const cleanPartialClone = async tempDir => {
  try {
    const entries = await fs.readdir(tempDir);
    for (const entry of entries) {
      await fs.rm(path.join(tempDir, entry), { recursive: true, force: true });
    }
  } catch (error) {
    // Directory may not exist yet, or be unreadable — non-fatal; the retry/clone
    // will surface any real problem with a clearer message.
    if (error?.code !== 'ENOENT') {
      reportError(error, { context: 'clean_partial_clone', tempDir, operation: 'empty_directory' });
    }
  }
};
