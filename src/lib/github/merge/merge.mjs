#!/usr/bin/env node
import { isOutOfBandRun } from '../../../ci-state/lib/states.mjs';
import { ghJson, listRecords } from '../automation/actions.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { runnerCapacityDiagnostic, checkIdentity, checksForHead, statusesForHead, workflowInventory, workflowRunsForRef } from '../../../ci-state/lib/provider.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
import { repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
/**
 * GitHub Merge Queue Library
 *
 * Provides utilities for the /merge command including:
 * - Label management (create/check 'ready' label)
 * - Fetching PRs with 'ready' label
 * - CI/CD status monitoring
 * - Sequential merge execution
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1143
 */

import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { promisify } from 'util';
import { exec as execCallback } from 'child_process';

const execRaw = promisify(execCallback);

import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { parseGitHubUrl } from '../index.mjs';
import { selectSessionPullRequest } from '../pulls/session-own-pr.mjs';
import { runShell } from '../../git-hosting/routing.mjs';
import { githubLimits } from '../../config/config.mjs';
import { ghWithRateLimitRetry, isReadOnlyGhCommand } from '../rate-limit.mjs';
import { getTerminalGitHubEntityErrorMessage, isTerminalGitHubEntityError } from '../terminal-state.mjs';
import { cancellableSleep } from '../../runtime/interruptible-sleep.mjs';
import { dropOutOfBandChecks } from '../ci/ci-stuck-runs.mjs';
import { summarizeCheckStates } from '../../../ci-state/lib/states.mjs';
// Issue #2182: draft detection and merge-failure classification live in one
// pure module shared by every merge call site.
import { classifyMergeError, evaluatePullRequestMergeability } from './merge-error-classification.mjs';
import { checkMergePrerequisites, prerequisiteHold, asMergeBlocker } from './merge-prerequisites.mjs';
import { checkIssueCompletionBeforeMerge } from '../issues/completion.mjs';
import { isRequirementsReportEnabled } from '../../prompts/issue-completion.mjs';
// Issues #3354/#3357: the one post-merge closing implementation for every merge path.
import { closeIssuesAfterMerge, formatIssueClosingReport, issueClosingOptions, unclosedIssueKeys } from '../issues/post-merge-issue-closing.mjs';

// Issue #1722: gh api `--paginate --slurp` responses for repos with many
// historical workflow runs can easily exceed Node's default 1 MB exec buffer
// (observed 12.7 MB on this repo's main branch). Default to the configured
// githubLimits.bufferMaxSize (10 MB; HIVE_MIND_GITHUB_BUFFER_MAX_SIZE) for all
// gh calls in this file.
//
// Issue #1726: every gh call in the merge subsystem must be rate-limit safe.
// Wrapping the local `exec` shim ensures all 25+ call sites pick up retry
// behaviour without per-call changes. Non-rate-limit errors continue to throw
// so genuine failures (404, auth, malformed JSON downstream) surface to the
// caller — they MUST NOT be swallowed as in the original /merge bug where a
// rate-limit error was silently treated as "no workflows".
// hive-exec-timeout-ok: every call gets githubLimits.execTimeoutMs unless it passes its own timeout
const exec = (cmd, opts = {}) =>
  ghWithRateLimitRetry(() => runShell(execRaw, cmd, { maxBuffer: githubLimits.bufferMaxSize, timeout: githubLimits.execTimeoutMs, ...opts }), {
    label: `gh exec (${cmd.split(/\s+/).slice(0, 3).join(' ')})`,
    retryTruncatedReply: isReadOnlyGhCommand(cmd),
  });

// Issue #1413: Import ready tag sync, timeline, and label constant from separate module
// to keep this file under the 1500 line limit
import { syncReadyTags, getLinkedPRsFromTimeline, READY_LABEL } from './ready-sync.mjs';
export { syncReadyTags, getLinkedPRsFromTimeline, READY_LABEL };

// Issue #2072: the long CI polling loops live in their own module (file size limit).
// Re-exported here so existing importers keep working.
import { waitForCI, waitForBranchCI } from './ci-wait.mjs';
export { waitForCI, waitForBranchCI };

/**
 * Check if 'ready' label exists in repository
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{exists: boolean, label: Object|null}>}
 */
export async function checkReadyLabelExists(owner, repo, verbose = false) {
  try {
    const { stdout } = await exec(`gh api repos/${owner}/${repo}/labels/${READY_LABEL.name} 2>/dev/null || echo ""`);
    if (stdout.trim()) {
      const label = JSON.parse(stdout.trim());
      // Check if the response is an error (404 Not Found returns JSON with "message" field)
      if (label.message === 'Not Found' || label.status === '404') {
        if (verbose) {
          console.log(`[VERBOSE] /merge: 'ready' label does not exist in ${owner}/${repo}`);
        }
        return { exists: false, label: null };
      }
      // Valid label has a 'name' field
      if (label.name) {
        if (verbose) {
          console.log(`[VERBOSE] /merge: 'ready' label exists in ${owner}/${repo}`);
        }
        return { exists: true, label };
      }
      // Unknown response format, treat as not found
      if (verbose) {
        console.log(`[VERBOSE] /merge: Unexpected response format when checking label in ${owner}/${repo}`);
      }
      return { exists: false, label: null };
    }
    if (verbose) {
      console.log(`[VERBOSE] /merge: 'ready' label does not exist in ${owner}/${repo}`);
    }
    return { exists: false, label: null };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error checking label: ${error.message}`);
    }
    return { exists: false, label: null };
  }
}

/**
 * Create 'ready' label in repository
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{success: boolean, label: Object|null, error: string|null}>}
 */
export async function createReadyLabel(owner, repo, verbose = false) {
  try {
    // Use gh api with -f flags to pass fields directly (avoids shell heredoc compatibility issues)
    const { stdout } = await exec(`gh api repos/${owner}/${repo}/labels -X POST -H "Accept: application/vnd.github+json" -f name="${READY_LABEL.name}" -f description="${READY_LABEL.description}" -f color="${READY_LABEL.color}"`);
    const label = JSON.parse(stdout.trim());

    if (verbose) {
      console.log(`[VERBOSE] /merge: Created 'ready' label in ${owner}/${repo}`);
    }

    return { success: true, label, error: null };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Failed to create label: ${error.message}`);
    }
    return { success: false, label: null, error: error.message };
  }
}

/**
 * Check if we have admin/write permissions to manage labels
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{canManageLabels: boolean, permission: string|null}>}
 */
export async function checkLabelPermissions(owner, repo, verbose = false) {
  try {
    const { stdout } = await exec(`gh api repos/${owner}/${repo} --jq .permissions`);
    const permissions = JSON.parse(stdout.trim());

    const canManageLabels = permissions.admin === true || permissions.push === true || permissions.maintain === true;

    if (verbose) {
      console.log(`[VERBOSE] /merge: Repository permissions for ${owner}/${repo}: ${JSON.stringify(permissions)}`);
      console.log(`[VERBOSE] /merge: Can manage labels: ${canManageLabels}`);
    }

    return {
      canManageLabels,
      permission: permissions.admin ? 'admin' : permissions.maintain ? 'maintain' : permissions.push ? 'push' : 'read',
    };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error checking permissions: ${error.message}`);
    }
    return { canManageLabels: false, permission: null };
  }
}

/**
 * Ensure 'ready' label exists, creating it if we have permissions
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{success: boolean, created: boolean, error: string|null}>}
 */
export async function ensureReadyLabel(owner, repo, verbose = false) {
  if (currentHost().name === 'bitbucket') return { success: true, created: false }; // Account-scoped comment labels.
  // Check if label already exists
  const { exists } = await checkReadyLabelExists(owner, repo, verbose);
  if (exists) {
    return { success: true, created: false, error: null };
  }

  // Check permissions before trying to create
  const { canManageLabels } = await checkLabelPermissions(owner, repo, verbose);
  if (!canManageLabels) {
    return {
      success: false,
      created: false,
      error: `No permission to create labels in ${owner}/${repo}. Please ask a repository admin to create the 'ready' label.`,
    };
  }

  // Create the label
  const createResult = await createReadyLabel(owner, repo, verbose);
  if (createResult.success) {
    return { success: true, created: true, error: null };
  }

  return { success: false, created: false, error: createResult.error };
}

/**
 * Fetch all open PRs with 'ready' label
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<Array<Object>>} Array of PR objects sorted by creation date
 */
export async function fetchReadyPullRequests(owner, repo, verbose = false) {
  try {
    const { stdout } = await exec(`gh pr list --repo ${owner}/${repo} --label "${READY_LABEL.name}" --state open --json number,title,url,createdAt,headRefName,author,mergeable,mergeStateStatus --limit 100`);

    const prs = JSON.parse(stdout.trim() || '[]');

    if (verbose) {
      console.log(`[VERBOSE] /merge: Found ${prs.length} open PRs with 'ready' label in ${owner}/${repo}`);
    }

    // Sort by creation date (oldest first)
    prs.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

    return prs;
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error fetching PRs: ${error.message}`);
    }
    return [];
  }
}

/**
 * Fetch all open issues with 'ready' label and find their linked PRs
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<Array<Object>>} Array of {issue, pr} objects sorted by creation date
 */
export async function fetchReadyIssuesWithPRs(owner, repo, verbose = false) {
  try {
    // Fetch open issues with 'ready' label
    const { stdout: issuesJson } = await exec(`gh issue list --repo ${owner}/${repo} --label "${READY_LABEL.name}" --state open --json number,title,url,createdAt --limit 100`);

    const issues = JSON.parse(issuesJson.trim() || '[]');

    if (verbose) {
      console.log(`[VERBOSE] /merge: Found ${issues.length} open issues with 'ready' label in ${owner}/${repo}`);
    }

    // For each issue, find linked PRs using the closing keyword search
    const result = [];
    for (const issue of issues) {
      try {
        // Search for PRs that reference this issue with closing keywords
        const { stdout: searchJson } = await exec(`gh pr list --repo ${owner}/${repo} --search "in:body closes #${issue.number} OR fixes #${issue.number} OR resolves #${issue.number}" --state open --json number,title,url,createdAt,headRefName,author,mergeable,mergeStateStatus --limit 5`);

        const linkedPRs = JSON.parse(searchJson.trim() || '[]');

        // The issue's own PR, oldest first: a parent's plan PR that also closes
        // this issue is on another issue's branch and is never picked (#2891).
        linkedPRs.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        const pr = selectSessionPullRequest(linkedPRs, issue.number, { rejected: other => verbose && console.log(`[VERBOSE] /merge: Issue #${issue.number}: skipping PR #${other.number}, its branch ${other.headRefName} belongs to another issue`) });
        if (pr) {
          // Use minimum of issue and PR creation dates for sorting
          result.push({ issue, pr, sortDate: new Date(Math.min(new Date(issue.createdAt), new Date(pr.createdAt))) });
          if (verbose) console.log(`[VERBOSE] /merge: Issue #${issue.number} linked to PR #${pr.number}`);
        } else if (verbose) {
          console.log(`[VERBOSE] /merge: Issue #${issue.number} has no linked open PR of its own`);
        }
      } catch (err) {
        if (verbose) {
          console.log(`[VERBOSE] /merge: Error finding linked PR for issue #${issue.number}: ${err.message}`);
        }
      }
    }

    // Sort by the minimum creation date
    result.sort((a, b) => a.sortDate - b.sortDate);

    return result;
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error fetching issues: ${error.message}`);
    }
    return [];
  }
}

/**
 * Get combined list of ready PRs (from both direct PR labels and issue labels)
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<Array<Object>>} Array of PR objects with optional issue reference, sorted by creation date
 */
export async function getAllReadyPRs(owner, repo, verbose = false) {
  // Fetch both direct PRs and issue-linked PRs in parallel
  const [directPRs, issueLinkedPRs] = await Promise.all([fetchReadyPullRequests(owner, repo, verbose), fetchReadyIssuesWithPRs(owner, repo, verbose)]);

  // Build a map to deduplicate by PR number
  const prMap = new Map();

  // Add direct PRs
  for (const pr of directPRs) {
    prMap.set(pr.number, {
      pr,
      issue: null,
      sortDate: new Date(pr.createdAt),
    });
  }

  // Add issue-linked PRs (may override if PR is already in map)
  for (const { issue, pr, sortDate } of issueLinkedPRs) {
    const existing = prMap.get(pr.number);
    if (existing) {
      // If PR exists, use the minimum of both sort dates
      existing.issue = issue;
      existing.sortDate = new Date(Math.min(existing.sortDate, sortDate));
    } else {
      prMap.set(pr.number, { pr, issue, sortDate });
    }
  }

  // Convert to array and sort by sortDate
  const result = Array.from(prMap.values());
  result.sort((a, b) => a.sortDate - b.sortDate);

  if (verbose) {
    console.log(`[VERBOSE] /merge: Total unique ready PRs: ${result.length}`);
    for (const { pr, issue } of result) {
      const issueInfo = issue ? ` (linked to issue #${issue.number})` : '';
      console.log(`[VERBOSE] /merge:   PR #${pr.number}: ${pr.title}${issueInfo}`);
    }
  }

  return result;
}

export async function readPullRequestChecks(owner, repo, prNumber, read = exec) {
  const head = async () => JSON.parse((await read(`gh pr view ${prNumber} --repo ${owner}/${repo} --json headRefOid`)).stdout).headRefOid;
  let sha = await head();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!/^[a-f0-9]{7,64}$/i.test(sha)) throw new Error('Missing or invalid PR head');
    const pages = async endpoint => JSON.parse((await read(`gh api repos/${owner}/${repo}/commits/${sha}/${endpoint} --paginate --slurp`)).stdout);
    const checkRuns = checksForHead(await pages('check-runs'), sha);
    // Native adapters expose their commit statuses as checks already.
    const statuses = currentHost().name === 'github' ? statusesForHead(await pages('status'), sha) : [];
    const current = await head();
    if (current === sha)
      return {
        sha,
        allChecks: [
          ...checkRuns.map(check => ({
            ...checkIdentity(check, sha),
            name: check.name,
            status: check.status,
            conclusion: check.conclusion,
            type: 'check_run',
            id: check.id,
            description: check.output?.title || check.output?.summary || null,
            html_url: check.html_url || check.details_url || null,
            checkSuiteId: check.check_suite?.id ?? null,
            startedAt: check.started_at,
          })),
          ...statuses,
        ],
      };
    sha = current;
  }
  throw new Error('PR head changed repeatedly during CI inspection');
}

/**
 * Check CI/CD status for a PR
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{status: string, checks: Array<Object>, allPassed: boolean, hasPending: boolean}>}
 */
export async function checkPRCIStatus(owner, repo, prNumber, verbose = false) {
  try {
    const { sha, allChecks } = await readPullRequestChecks(owner, repo, prNumber);

    // Issue #1304: If no checks exist yet, treat as pending
    // This handles the race condition where CI hasn't started yet after a commit is pushed.
    // An empty array would otherwise pass all checks due to JavaScript's vacuous truth
    // ([].every(fn) returns true for any fn).
    if (allChecks.length === 0) {
      if (verbose) {
        // Issue #1712: Reword for clarity — empty check-runs API response, not "no CI configured".
        const commitUrl = `${hostingRepositoryUrl(owner, repo)}/commit/${sha}`;
        console.log(`[VERBOSE] /merge: PR #${prNumber} HEAD ${commitUrl} has no check-runs/statuses registered yet — treating as pending`);
      }
      return {
        status: 'pending',
        checks: [],
        allPassed: false,
        hasPending: true,
        // Issue #4258: lets waitForCI ask whether CI can start at all (Actions disabled).
        noChecksRegistered: true,
        sha,
      };
    }

    // Issue #4048: a failed/running workflow_dispatch or schedule run is not part of the PR merge state.
    const { checks: prChecks, outOfBand } = await dropOutOfBandChecks(allChecks, () => getWorkflowRunsForSha(owner, repo, sha, verbose));
    // Issue #4258: the shared classification. `action_required` is `approval_required` (was
    // `unknown`, which waitForCI polled for 30 minutes), `startup_failure` is a failure. A merge
    // queue keeps treating `cancelled` as a failure and stale-only checks as `unknown`, as before.
    const summary = summarizeCheckStates(prChecks);
    const hasPending = summary.hasPending || summary.hasQueued;
    const allPassed = summary.allPassed;
    let status = prChecks.length === 0 ? 'success' : summary.status;
    if (status === 'cancelled') status = summary.hasCancelled ? 'failure' : 'unknown';

    if (verbose) {
      console.log(`[VERBOSE] /merge: PR #${prNumber} CI status: ${status}`);
      console.log(`[VERBOSE] /merge:   Checks: ${allChecks.length}, Passed: ${allPassed}, Pending: ${hasPending}`);
      for (const check of allChecks) {
        console.log(`[VERBOSE] /merge:     - ${check.name}: ${check.status}/${check.conclusion}${outOfBand.some(o => o.checkSuiteId === check.checkSuiteId) ? ' (out-of-band, ignored)' : ''}`);
      }
    }

    return { status, sha, checks: prChecks, allPassed: allPassed || prChecks.length === 0, hasPending, approvalChecks: summary.approvalChecks, outOfBandChecks: outOfBand };
  } catch (error) {
    if (isTerminalGitHubEntityError(error)) {
      const terminalError = getTerminalGitHubEntityErrorMessage(error);
      if (verbose) console.log(`[VERBOSE] /merge: Terminal ${currentHost().displayName} entity error while checking CI status for PR #${prNumber}: ${terminalError}`);
      return {
        status: 'terminal_github_entity_error',
        checks: [],
        allPassed: false,
        hasPending: false,
        error: terminalError,
      };
    }
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error checking CI status: ${error.message}`);
    }
    return {
      diagnosis: diagnoseFailure('Pull request CI inventory', error),
      status: 'unknown',
      checks: [],
      allPassed: false,
      hasPending: false,
    };
  }
}

/**
 * Check if PR is mergeable
 *
 * Issue #1339: GitHub computes mergeability asynchronously. The first request may return
 * mergeable: null and mergeStateStatus: 'UNKNOWN' while the computation is in progress.
 * We retry up to 3 times with a 5-second delay between attempts to handle this case.
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {boolean} verbose - Whether to log verbose output
 * @param {Object} [options] - Extra options
 * @param {Function} [options.isCancelled] - Issue #2072: polled during the retry delay so a cancel aborts the wait
 * @returns {Promise<{mergeable: boolean, mergeableState?: string|null, mergeStateStatus?: string|null, reason: string|null, terminal?: boolean, cancelled?: boolean}>}
 */
export async function checkPRMergeable(owner, repo, prNumber, verbose = false, options = {}) {
  const { isCancelled = null } = options;
  // Issue #1339: GitHub computes mergeability asynchronously. When mergeStateStatus is
  // 'UNKNOWN', it means GitHub hasn't calculated the merge state yet. Retry a few times.
  const MAX_UNKNOWN_RETRIES = 3;
  const UNKNOWN_RETRY_DELAY_MS = 5000;

  for (let attempt = 0; attempt < MAX_UNKNOWN_RETRIES; attempt++) {
    if (isCancelled?.()) return { mergeable: false, reason: 'Operation was cancelled', cancelled: true };
    try {
      // Issue #2182: `isDraft` MUST be part of this query. GitHub answers
      // mergeable=MERGEABLE / mergeStateStatus=CLEAN for a draft pull request
      // with no other blockers, so without this field a draft PR was declared
      // mergeable and `gh pr merge` failed forever with
      // "Pull Request is still a draft".
      const { stdout } = await exec(`gh pr view ${prNumber} --repo ${owner}/${repo} --json isDraft,mergeable,mergeStateStatus,headRefOid`);
      const pr = JSON.parse(stdout.trim());

      // Issue #1339: If mergeStateStatus is 'UNKNOWN', GitHub is still computing.
      // Wait and retry instead of immediately skipping the PR.
      if (pr.mergeStateStatus === 'UNKNOWN' || pr.mergeable === null) {
        if (attempt < MAX_UNKNOWN_RETRIES - 1) {
          if (verbose) {
            console.log(`[VERBOSE] /merge: PR #${prNumber} mergeability is UNKNOWN (attempt ${attempt + 1}/${MAX_UNKNOWN_RETRIES}), retrying in ${UNKNOWN_RETRY_DELAY_MS / 1000}s...`);
          }
          await cancellableSleep(UNKNOWN_RETRY_DELAY_MS, isCancelled);
          continue;
        }
        // All retries exhausted, still UNKNOWN - treat as not mergeable
        if (verbose) {
          console.log(`[VERBOSE] /merge: PR #${prNumber} mergeability still UNKNOWN after ${MAX_UNKNOWN_RETRIES} attempts`);
        }
        return { mergeable: false, mergeableState: pr.mergeable, mergeStateStatus: pr.mergeStateStatus, reason: `Merge state: UNKNOWN (${currentHost().displayName} could not compute mergeability after ${MAX_UNKNOWN_RETRIES} attempts)` };
      }

      const evaluation = evaluatePullRequestMergeability(pr);

      if (verbose) {
        // Issue #2182: isDraft is logged explicitly. In the reported 4.5-day run
        // the log only ever showed "mergeable: true, state: CLEAN", which hid the
        // actual blocker.
        console.log(`[VERBOSE] /merge: PR #${prNumber} mergeable: ${evaluation.mergeable}, state: ${pr.mergeStateStatus}, isDraft: ${pr.isDraft === true}`);
      }

      return { mergeable: evaluation.mergeable, isDraft: evaluation.isDraft, mergeableState: evaluation.mergeableState, mergeStateStatus: evaluation.mergeStateStatus, reason: evaluation.reason, headSha: pr.headRefOid };
    } catch (error) {
      if (isTerminalGitHubEntityError(error)) {
        const terminalError = getTerminalGitHubEntityErrorMessage(error);
        if (verbose) console.log(`[VERBOSE] /merge: Terminal ${currentHost().displayName} entity error while checking mergeability for PR #${prNumber}: ${terminalError}`);
        return { mergeable: false, reason: terminalError, terminal: true };
      }

      if (verbose) {
        console.log(`[VERBOSE] /merge: Error checking mergeability: ${error.message}`);
      }
      return { mergeable: false, reason: error.message };
    }
  }

  // Should not reach here, but return safe default
  return { mergeable: false, reason: 'Merge state: UNKNOWN' };
}

/**
 * Check if the authenticated user has write/merge permissions on the repository
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{canMerge: boolean, permission: string|null, error?: string}>}
 */
export async function checkMergePermissions(owner, repo, verbose = false) {
  try {
    const { stdout } = await exec(`gh api repos/${owner}/${repo} --jq '.permissions'`);
    const permissions = JSON.parse(stdout.trim());

    const writeLevels = ['admin', 'maintain', 'push'];
    const granted = writeLevels.find(level => permissions?.[level] === true);
    if (!granted && !writeLevels.every(level => permissions?.[level] === false)) throw new Error('Missing or invalid repository permissions');
    const canMerge = Boolean(granted);

    if (verbose) {
      console.log(`[VERBOSE] /merge: Merge permissions for ${owner}/${repo}: push=${permissions.push}, admin=${permissions.admin}, maintain=${permissions.maintain}`);
      console.log(`[VERBOSE] /merge: Can merge: ${canMerge}`);
    }

    return {
      canMerge,
      permission: granted || 'read',
    };
  } catch (error) {
    const detail = error instanceof SyntaxError ? 'Empty or malformed permissions JSON' : sanitizeCredentialText(error.stderr?.toString().trim() || error.message);
    const message = `gh api repos/${owner}/${repo} --jq '.permissions': ${detail}`;
    if (verbose) console.log(`[VERBOSE] /merge: Error checking merge permissions: ${message}`);
    return { canMerge: false, permission: null, error: message };
  }
}

/**
 * Merge a pull request
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {Object} options - Merge options
 * @param {string} options.mergeMethod - Merge method: 'merge', 'squash', or 'rebase' (default: 'merge'). Must specify one method non-interactively (Issue #1269).
 * @param {boolean} options.squash - DEPRECATED: Use mergeMethod: 'squash' instead
 * @param {boolean} options.deleteAfter - Whether to delete branch after merge (default: false)
 * @param {boolean} [options.autoCloseLinkedIssues] - Close intended issues GitHub left open after the merge (default: on; HIVE_MIND_AUTO_CLOSE_LINKED_ISSUES=false only reports, #3354)
 * @param {boolean} [options.allowCrossRepositoryClosing] - Allow author-written closing references to other repositories (default: on, #3358)
 * @param {boolean} [options.closeCompletedParents] - Close parents whose work is complete (default: on, #3359)
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{success: boolean, error: string|null, issueClosing?: Object, unclosedIssues?: string[]}>}
 */
export async function mergePullRequest(owner, repo, prNumber, options = {}, verbose = false) {
  const { mergeMethod = 'merge', squash = false, deleteAfter = false } = options;

  try {
    // Issue #2335: every merge entry point, including the queue, re-reads the
    // description and refuses to merge a pull request that does not close its issues.
    // Issue #2406: with the experimental --requirements-report (#3469), nor one without a current, complete requirements report.
    const links = await checkIssueCompletionBeforeMerge({ owner, repo, prNumber, issueNumber: options.issueNumber, closedIssuePolicy: options.closedIssuePolicy, logger: async message => console.log(message), verbose, allowCrossRepositoryClosing: issueClosingOptions(options).allowCrossRepositoryClosing, requirementsReport: isRequirementsReportEnabled(options) });
    if (links.blocker) return { success: false, error: links.blocker.message, category: links.blocker.reason, terminal: true, recoverable: false, resolution: links.blocker.resolution, blocker: links.blocker };
    if (Object.hasOwn(options, 'checkedHeadSha') && (!options.checkedHeadSha || links.headSha !== options.checkedHeadSha)) return { success: false, error: 'Pull request head changed since CI verification. Recheck the new revision.', unverified: true };
    if ((options.checkMergePrerequisites ?? options['check-merge-prerequisites']) !== false) {
      const hold = prerequisiteHold(await checkMergePrerequisites({ owner, repo, prNumber, issueNumber: options.issueNumber ?? links.snapshot.primaryIssue?.number, snapshot: links.snapshot }));
      if (hold) return { success: false, error: hold.message, category: hold.reason, terminal: true, recoverable: false, resolution: hold.resolution, blocker: asMergeBlocker(hold) };
    }
    let mergeArgs = `--repo ${owner}/${repo}`;
    // Issue #2406: merge exactly the commit that was verified, not one pushed since.
    if (links.headSha) mergeArgs += ` --match-head-commit ${links.headSha}`;

    // Issue #1269: gh pr merge requires --merge, --squash, or --rebase when running non-interactively
    // We must always specify a merge method to prevent the command from hanging or failing
    if (squash || mergeMethod === 'squash') {
      mergeArgs += ' --squash';
    } else if (mergeMethod === 'rebase') {
      mergeArgs += ' --rebase';
    } else {
      // Default to --merge for standard merge commits
      mergeArgs += ' --merge';
    }

    if (deleteAfter) {
      mergeArgs += ' --delete-branch';
    }

    let writeError, merged;
    try {
      await exec(`gh pr merge ${prNumber} ${mergeArgs}`);
    } catch (error) {
      writeError = error;
    }
    // Exit zero can mean queued, and the merge may have landed despite
    // a lost reply. Read the exact PR before issuing any closing writes.
    try {
      const { stdout } = await exec(`gh pr view ${prNumber} --repo ${owner}/${repo} --json number,state,headRefOid,baseRefName,mergeCommit`);
      merged = JSON.parse(stdout);
    } catch (error) {
      return { success: false, unverified: true, error: diagnoseFailure('Merge readback', error, { secondary: writeError ? [writeError] : [] }).message };
    }
    if (merged?.number !== Number(prNumber) || merged?.headRefOid !== links.headSha || merged?.baseRefName !== links.snapshot.pr.base?.ref || merged?.state !== 'MERGED' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(merged?.mergeCommit?.oid)) {
      if (writeError && merged?.state === 'OPEN' && merged.number === Number(prNumber) && merged.headRefOid === links.headSha) throw writeError;
      return { success: false, unverified: true, error: 'Merge not confirmed for the checked revision and base. Inspect the pull request before retrying.' };
    }
    if (writeError) console.warn('Merge confirmed on readback despite a failed command response.', diagnoseFailure('Merge response', writeError).message);
    // Issue #3355: verify every intended issue closed; close (or, when switched off, report) the rest.
    const issueClosing = await closeIssuesAfterMerge(links.snapshot, options, { logger: async message => console.warn(message) });
    for (const line of formatIssueClosingReport(issueClosing)) console.log(line);

    if (verbose) {
      console.log(`[VERBOSE] /merge: Successfully merged PR #${prNumber}`);
    }

    return { success: true, mergeCommitSha: merged.mergeCommit.oid, error: null, issueClosing, unclosedIssues: unclosedIssueKeys(issueClosing) };
  } catch (error) {
    // Issue #2182: classify the failure so watch loops can stop (or self-heal)
    // instead of retrying an impossible merge every 120 seconds forever.
    const classification = classifyMergeError(error.message);
    if (verbose) {
      console.log(`[VERBOSE] /merge: Failed to merge PR #${prNumber}: ${error.message}`);
      console.log(`[VERBOSE] /merge: Failure category: ${classification.category} (terminal=${classification.terminal}, recoverable=${classification.recoverable})`);
    }
    return { success: false, error: error.message, category: classification.category, terminal: classification.terminal, recoverable: classification.recoverable, resolution: classification.resolution };
  }
}

// Issue #2182: re-exported so merge call sites can import classification from
// the same module they already use for merging.
export { classifyMergeError, evaluatePullRequestMergeability, MERGE_ERROR_CATEGORIES, MAX_CONSECUTIVE_MERGE_FAILURES } from './merge-error-classification.mjs';

/**
 * Parse and validate a repository URL for the merge command
 * @param {string} url - Repository URL
 * @returns {{valid: boolean, owner: string|null, repo: string|null, error: string|null}}
 */
export function parseRepositoryUrl(url) {
  const parsed = parseGitHubUrl(url);

  if (!parsed.valid) {
    return { valid: false, owner: null, repo: null, error: parsed.error };
  }

  // Accept repo, issues_list, pulls_list, or organization URLs
  if (parsed.type === 'repo' || parsed.type === 'issues_list' || parsed.type === 'pulls_list') {
    return { valid: true, owner: parsed.owner, repo: parsed.repo, error: null };
  }

  if (parsed.type === 'user' || parsed.type === 'organization') {
    return {
      valid: false,
      owner: parsed.owner,
      repo: null,
      error: 'URL points to a user/organization. Please provide a specific repository URL.',
    };
  }

  return {
    valid: false,
    owner: parsed.owner,
    repo: parsed.repo,
    error: `URL type '${parsed.type}' is not supported for merge queue. Please provide a repository URL.`,
  };
}

/**
 * Statuses we treat as "still running" / "not yet finished".
 * Issue #1722: be exhaustive — GitHub uses several non-completed statuses.
 */
const ACTIVE_RUN_STATUSES = ['in_progress', 'queued', 'waiting', 'requested', 'pending'];

/**
 * Get active workflow runs on a specific branch
 * Issue #1307: Used to check if there are any in-progress or queued runs on the target branch
 * Issue #1722: Filter on the server side per status, otherwise the unfiltered
 * `--paginate --slurp` response can overflow exec maxBuffer on busy repos
 * (observed 12.7 MB on link-assistant/hive-mind main). Also: errors are now
 * surfaced rather than swallowed as `hasActiveRuns: false`, which previously
 * caused /merge to merge on top of a still-running CI run.
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {string} branch - Branch name (default: main)
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{runs: Array<Object>, hasActiveRuns: boolean, count: number}>}
 */
export async function getActiveBranchRuns(owner, repo, branch = 'main', verbose = false) {
  const seen = new Set();
  const runs = [];
  for (const status of ACTIVE_RUN_STATUSES) {
    const { stdout } = await exec(`gh api "repos/${owner}/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&status=${status}&per_page=100" --paginate --slurp`);
    for (const run of workflowRunsForRef(JSON.parse(stdout), { branch })) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      runs.push({
        id: run.id,
        name: run.name,
        status: run.status,
        event: run.event || null,
        created_at: run.created_at,
        html_url: run.html_url,
      });
    }
  }

  if (verbose) {
    console.log(`[VERBOSE] /merge: Found ${runs.length} active runs on ${owner}/${repo} branch ${branch}`);
    for (const run of runs) {
      console.log(`[VERBOSE] /merge:   - Run #${run.id}: ${run.name} (${run.status})`);
    }
  }

  return {
    runs,
    hasActiveRuns: runs.length > 0,
    count: runs.length,
  };
}

/**
 * Get the default branch for a repository
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<string>} Default branch name (e.g., 'main' or 'master')
 */
export async function getDefaultBranch(owner, repo, verbose = false, { throwOnError = false } = {}) {
  try {
    const { stdout } = await exec(`gh api repos/${owner}/${repo} --jq '.default_branch'`);
    const branch = stdout.trim();

    if (verbose) {
      console.log(`[VERBOSE] /merge: Default branch for ${owner}/${repo}: ${branch}`);
    }

    if (!branch || branch === 'null' || /\s/.test(branch)) throw new Error('Missing default branch');
    return branch;
  } catch (error) {
    if (throwOnError) throw error;
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error getting default branch, falling back to 'main': ${error.message}`);
    }
    return 'main';
  }
}

/**
 * Get annotations for a check run
 * Issue #1314: Used to detect billing limit errors
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} checkRunId - Check run ID
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<Array<Object>>} Array of annotation objects
 */
export async function getCheckRunAnnotations(owner, repo, checkRunId, verbose = false, { strict = false } = {}) {
  try {
    const annotations = listRecords(await ghJson(['api', `repos/${owner}/${repo}/check-runs/${checkRunId}/annotations`, '--paginate', '--slurp']));
    if (verbose) {
      console.log(`[VERBOSE] /merge: Check run ${checkRunId} has ${annotations.length} annotations`);
    }

    return annotations;
  } catch (error) {
    if (strict) throw error;
    if (verbose) {
      console.log(`[VERBOSE] /merge: ${diagnoseFailure('Check run annotations', error).message}`);
    }
    return [];
  }
}

/**
 * Check if repository is private
 * Issue #1314: Used to determine behavior when billing limits are reached
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{isPrivate: boolean, visibility: string|null}>}
 */
export async function getRepoVisibility(owner, repo, verbose = false) {
  try {
    const info = await ghJson(['api', `repos/${owner}/${repo}`, '--jq', '{isPrivate: .private, visibility: .visibility}']);
    if (info?.message || info?.error || !['private', 'public', 'internal'].includes(info?.visibility) || info.isPrivate !== (info.visibility !== 'public')) throw new Error('Inconsistent repository visibility');
    if (verbose) {
      console.log(`[VERBOSE] /merge: Repository ${owner}/${repo} visibility: ${info.visibility}, private: ${info.isPrivate}`);
    }

    return {
      isPrivate: info.isPrivate === true,
      visibility: info.visibility || null,
    };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: ${diagnoseFailure('Repository visibility', error).message}`);
    }
    // Assume private if we can't determine (safer default)
    return { isPrivate: true, visibility: null };
  }
}

/**
 * Known billing limit error message pattern
 * Issue #1314: This is the exact message GitHub uses for billing/spending limit errors
 */
export const BILLING_LIMIT_ERROR_PATTERN = 'The job was not started because recent account payments have failed or your spending limit needs to be increased';

/**
 * Check if CI failure is due to billing/spending limits
 * Issue #1314: Detects when GitHub Actions jobs fail due to billing issues rather than code problems
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {boolean} verbose - Whether to log verbose output
 * @param {string|null} expectedSha - Head used for the CI decision
 * @returns {Promise<{isBillingLimitError: boolean, message: string|null, affectedJobs: string[], allJobsAffected: boolean}>}
 */
export async function checkForBillingLimitError(owner, repo, prNumber, verbose = false, expectedSha = null) {
  if (currentHost().name !== 'github') return { isBillingLimitError: false, message: null, affectedJobs: [], allJobsAffected: false };
  try {
    const prData = await ghJson(['pr', 'view', String(prNumber), '--repo', `${owner}/${repo}`, '--json', 'headRefOid']);
    const sha = prData?.headRefOid;
    if (prData?.errors || typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha) || (expectedSha !== null && sha !== expectedSha)) throw new Error('Unverified billing check head');
    const runs = listRecords(await ghJson(['api', `repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=100`, '--paginate', '--slurp']), 'workflow_runs');
    if (runs.some(run => run.head_sha !== sha)) throw new Error('Workflow does not match billing check head');
    // Unrelated dispatches and schedules cannot explain a PR failure.
    const runIds = runs.filter(run => !isOutOfBandRun(run)).map(run => run.id);
    if (verbose) {
      console.log(`[VERBOSE] /merge: Found ${runIds.length} workflow runs for PR #${prNumber} at SHA ${sha.substring(0, 7)}`);
    }

    const affectedJobs = [];
    let unavailable;
    let totalJobs = 0;

    for (const runId of runIds) {
      try {
        const jobs = listRecords(await ghJson(['api', `repos/${owner}/${repo}/actions/runs/${runId}/jobs`, '--paginate', '--slurp']), 'jobs');
        for (const job of jobs) {
          if (job.head_sha !== sha || job.run_id !== runId || !Array.isArray(job.steps) || !job.name || (job.runner_id !== null && !Number.isSafeInteger(job.runner_id))) throw new Error('Incomplete or mismatched workflow job');
          totalJobs++;

          // Check for billing limit indicators:
          // 1. Conclusion is failure
          // 2. Steps array is empty (no steps were executed)
          // 3. Runner ID is 0 or null (no runner was assigned)
          const hasNoSteps = job.steps.length === 0;
          const hasNoRunner = job.runner_id === 0 || job.runner_id === null;

          if (['failure', 'cancelled', 'timed_out', 'startup_failure'].includes(job.conclusion) && hasNoSteps && hasNoRunner) {
            // Fetch annotations to confirm billing limit error
            const annotations = await getCheckRunAnnotations(owner, repo, job.id, verbose, { strict: true });

            if (annotations.some(a => typeof a?.message !== 'string')) throw new Error('Invalid job annotation');
            if (annotations.some(a => runnerCapacityDiagnostic(a.message))) return { isBillingLimitError: false, runnerCapacity: job.name, sha };
            if (job.conclusion !== 'failure') continue;
            const billingAnnotation = annotations.find(a => a.message?.includes(BILLING_LIMIT_ERROR_PATTERN));

            if (billingAnnotation) {
              affectedJobs.push(job.name);

              if (verbose) {
                console.log(`[VERBOSE] /merge: Job "${job.name}" (ID: ${job.id}) failed due to billing limits`);
              }
            }
          }
        }
      } catch (error) {
        unavailable ??= diagnoseFailure('Billing evidence', error);
        if (verbose) {
          console.log(`[VERBOSE] /merge: Error checking jobs for run ${runId}: ${unavailable.message}`);
        }
      }
    }

    const isBillingLimitError = affectedJobs.length > 0;
    const allJobsAffected = !unavailable && totalJobs > 0 && affectedJobs.length === totalJobs;

    if (verbose && isBillingLimitError) {
      console.log(`[VERBOSE] /merge: Billing limit detected - ${affectedJobs.length}/${totalJobs} jobs affected`);
    }

    return {
      isBillingLimitError,
      message: isBillingLimitError ? BILLING_LIMIT_ERROR_PATTERN : null,
      affectedJobs,
      allJobsAffected,
      ...(unavailable && { coverage: 'unavailable', diagnosis: unavailable }),
    };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: ${diagnoseFailure('Billing evidence', error).message}`);
    }
    return {
      isBillingLimitError: false,
      coverage: 'unavailable',
      diagnosis: diagnoseFailure('Billing evidence', error),
      message: null,
      affectedJobs: [],
      allJobsAffected: false,
    };
  }
}

/**
 * Re-run all jobs in a workflow run
 * Issue #1314: Used to re-trigger CI jobs that were cancelled or not started
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} runId - Workflow run ID
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{success: boolean, error: string|null}>}
 */
export async function rerunWorkflowRun(owner, repo, runId, verbose = false) {
  try {
    await exec(`gh api repos/${owner}/${repo}/actions/runs/${runId}/rerun -X POST`);
    // GitHub returns 201 on success
    if (verbose) {
      console.log(`[VERBOSE] /merge: Successfully triggered re-run for workflow ${runId}`);
    }
    return { success: true, error: null };
  } catch (error) {
    // exec throws when command exits non-zero (e.g., 404 Not Found)
    const errorMessage = commandOutput(error) || error.message;
    if (verbose) {
      console.log(`[VERBOSE] /merge: Failed to re-run workflow ${runId}: ${errorMessage}`);
    }
    return { success: false, error: errorMessage };
  }
}

/**
 * Cancel a workflow run (issue #4048). A run stuck in `queued` with no jobs
 * cannot be re-run until it completes, so it is cancelled first. With
 * `force: true` it uses `POST .../force-cancel`, which GitHub documents for
 * runs that do not respond to a normal cancel.
 * @returns {Promise<{success: boolean, forced: boolean, error: string|null}>}
 */
export async function cancelWorkflowRun(owner, repo, runId, { force = false, verbose = false } = {}) {
  const endpoint = force ? 'force-cancel' : 'cancel';
  try {
    await exec(`gh api repos/${owner}/${repo}/actions/runs/${runId}/${endpoint} -X POST`);
    if (verbose) console.log(`[VERBOSE] /merge: ${endpoint} accepted for workflow run ${runId}`);
    return { success: true, forced: force, error: null };
  } catch (error) {
    const errorMessage = commandOutput(error) || error.message;
    if (verbose) console.log(`[VERBOSE] /merge: ${endpoint} failed for workflow run ${runId}: ${errorMessage}`);
    return { success: false, forced: force, error: errorMessage };
  }
}

/**
 * Re-run only failed jobs in a workflow run
 * Issue #1314: More targeted than full re-run, only retries failed jobs
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} runId - Workflow run ID
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{success: boolean, error: string|null}>}
 */
export async function rerunFailedJobs(owner, repo, runId, verbose = false) {
  try {
    await exec(`gh api repos/${owner}/${repo}/actions/runs/${runId}/rerun-failed-jobs -X POST`);
    // GitHub returns 201 on success
    if (verbose) {
      console.log(`[VERBOSE] /merge: Successfully triggered re-run of failed jobs for workflow ${runId}`);
    }
    return { success: true, error: null };
  } catch (error) {
    const errorMessage = commandOutput(error) || error.message;
    if (verbose) {
      console.log(`[VERBOSE] /merge: Failed to re-run failed jobs for workflow ${runId}: ${errorMessage}`);
    }
    return { success: false, error: errorMessage };
  }
}

/**
 * Get detailed CI status for a PR, distinguishing between different non-success states
 * Issue #1314: Enhanced version that separates cancelled, queued, and billing-limited states
 *
 * Possible returned statuses:
 * - 'success': All checks passed
 * - 'failure': Some checks failed (genuine code failures, timed_out, startup_failure)
 * - 'approval_required': A check waits for a maintainer to approve its workflow run
 *   (`action_required`) and none failed — issue #4258, the AI cannot resolve it
 * - 'cancelled': Some checks were cancelled or stale (need re-triggering)
 * - 'pending': Some checks are still running, queued, waiting, or requested
 * - 'billing_limit': Failures are due to billing/spending limits (determined by caller)
 * - 'no_checks': No CI checks found yet (race condition after push)
 * - 'unknown': Unable to determine status
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<Object>} Detailed CI status object
 */
export async function getDetailedCIStatus(owner, repo, prNumber, verbose = false) {
  try {
    const { sha, allChecks } = await readPullRequestChecks(owner, repo, prNumber);

    // No checks yet
    if (allChecks.length === 0) {
      if (verbose) {
        // Issue #1712: Reword to avoid "no CI checks" sounding like "no CI configured".
        // We are inspecting the GitHub `/commits/{sha}/check-runs` and `/commits/{sha}/status` endpoints;
        // an empty result means no check-runs/statuses are registered yet for this commit, NOT that the
        // repository has no CI/CD workflows. The caller (`getMergeBlockers`) decides between race
        // condition vs. "no CI configured" based on additional API calls.
        const commitUrl = `${hostingRepositoryUrl(owner, repo)}/commit/${sha}`;
        console.log(`[VERBOSE] /merge: PR #${prNumber} HEAD ${commitUrl} has no check-runs or commit statuses registered yet (status=no_checks; race vs. no-CI distinction is decided downstream)`);
      }
      return {
        status: 'no_checks',
        checks: [],
        sha,
        hasFailures: false,
        hasApproval: false,
        approvalChecks: [],
        hasCancelled: false,
        hasStale: false,
        hasPending: false,
        hasQueued: false,
        allPassed: false,
        failedChecks: [],
        cancelledChecks: [],
        staleChecks: [],
        pendingChecks: [],
        queuedChecks: [],
        passedChecks: [],
      };
    }

    // Issue #4258: one shared classification (src/ci-state). `action_required` (as status or
    // conclusion) is no longer a failure the AI is restarted for: it is `approval_required`, a
    // maintainer has to approve the run. `startup_failure` is a failure.
    const { status, passedChecks, failedChecks, approvalChecks, cancelledChecks, staleChecks, pendingChecks, queuedChecks, hasFailures, hasApproval, hasCancelled, hasStale, hasPending, hasQueued, allPassed } = summarizeCheckStates(allChecks);

    if (verbose) {
      console.log(`[VERBOSE] /merge: PR #${prNumber} detailed CI status: ${status}`);
      console.log(`[VERBOSE] /merge:   Total: ${allChecks.length}, Passed: ${passedChecks.length}, Failed: ${failedChecks.length}, Approval required: ${approvalChecks.length}, Cancelled: ${cancelledChecks.length}, Stale: ${staleChecks.length}, Pending: ${pendingChecks.length}, Queued: ${queuedChecks.length}`);
    }

    return {
      status,
      checks: allChecks,
      sha,
      hasFailures,
      hasApproval,
      approvalChecks,
      hasCancelled,
      hasStale,
      hasPending,
      hasQueued,
      allPassed,
      failedChecks,
      cancelledChecks,
      staleChecks,
      pendingChecks,
      queuedChecks,
      passedChecks,
    };
  } catch (error) {
    if (isTerminalGitHubEntityError(error)) {
      const terminalError = getTerminalGitHubEntityErrorMessage(error);
      if (verbose) console.log(`[VERBOSE] /merge: Terminal ${currentHost().displayName} entity error while getting detailed CI status for PR #${prNumber}: ${terminalError}`);
      return {
        status: 'terminal_github_entity_error',
        checks: [],
        sha: null,
        hasFailures: false,
        hasApproval: false,
        approvalChecks: [],
        hasCancelled: false,
        hasStale: false,
        hasPending: false,
        hasQueued: false,
        allPassed: false,
        failedChecks: [],
        cancelledChecks: [],
        staleChecks: [],
        pendingChecks: [],
        queuedChecks: [],
        passedChecks: [],
        error: terminalError,
      };
    }
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error getting detailed CI status: ${error.message}`);
    }
    return {
      diagnosis: diagnoseFailure('Pull request CI inventory', error),
      status: 'unknown',
      checks: [],
      sha: null,
      hasFailures: false,
      hasApproval: false,
      approvalChecks: [],
      hasCancelled: false,
      hasStale: false,
      hasPending: false,
      hasQueued: false,
      allPassed: false,
      failedChecks: [],
      cancelledChecks: [],
      staleChecks: [],
      pendingChecks: [],
      queuedChecks: [],
      passedChecks: [],
    };
  }
}

/**
 * Get workflow run IDs for a specific commit SHA
 * Issue #1314: Helper to find workflow runs to re-trigger
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {string} sha - Commit SHA
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<Array<{id: number, status: string, conclusion: string|null, name: string, html_url: string, path: string}>>}
 */
export async function getWorkflowRunsForSha(owner, repo, sha, verbose = false, { throwOnError = false } = {}) {
  try {
    const { stdout } = await exec(`gh api "repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=100" --paginate --slurp`);
    const runs = workflowRunsForRef(JSON.parse(stdout), { sha })
      // Issue #4048: event/checkSuiteId tell out-of-band (workflow_dispatch, schedule) runs apart;
      // createdAt/runStartedAt let callers detect runs that have been queued for hours.
      .map(run => ({ sha: run.head_sha, provider: 'github-actions', id: run.id, status: run.status, conclusion: run.conclusion, name: run.name, html_url: run.html_url, path: run.path, event: run.event || null, checkSuiteId: run.check_suite_id ?? null, createdAt: run.created_at || null, runStartedAt: run.run_started_at || null, updatedAt: run.updated_at || null }));

    if (verbose) {
      // Issue #1712: Include the commit URL (not just SHA) and the workflow run html_url
      // so the user can click through to GitHub instead of pasting IDs into a URL by hand.
      // The run html_url already encodes the run ID, so we don't repeat it as a separate field.
      const commitUrl = `${hostingRepositoryUrl(owner, repo)}/commit/${sha}`;
      console.log(`[VERBOSE] /merge: Found ${runs.length} workflow run(s) for ${commitUrl}`);
      for (const run of runs) {
        const concPart = run.conclusion ? `/${run.conclusion}` : '';
        console.log(`[VERBOSE] /merge:   - ${run.name} [${run.status}${concPart}${run.event && run.event !== 'pull_request' ? `, event=${run.event}` : ''}${run.status === 'queued' && run.createdAt ? `, queued since ${run.createdAt}` : ''}]: ${run.html_url}`);
      }
    }

    return runs;
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error fetching workflow runs for SHA ${sha}: ${error.message}`);
    }
    if (throwOnError) throw error;
    return [];
  }
}

/**
 * Get the job count for a specific workflow run.
 *
 * Issue #1690: Used to detect "invalid workflow file" failures. When a workflow file
 * has a syntax error (e.g., `Unrecognized named-value: 'env'`), GitHub creates a
 * workflow_run with `status=completed, conclusion=failure` but never instantiates
 * any jobs — `total_count: 0`. Such workflow runs will never produce check-runs.
 *
 * Distinguishing this from a real failure (where check-runs exist for the failed jobs)
 * lets the auto-merge loop break out of "waiting for check-runs to appear" and
 * propagate the error to the AI solver as a real failure.
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number|string} runId - Workflow run ID
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<number|null>} - Total job count, or null on error
 */
export async function getWorkflowRunJobsCount(owner, repo, runId, verbose = false) {
  try {
    // Issue #1690: We only need the total_count field, so a single page is sufficient and
    // adding --paginate would defeat the --jq selector. Use --silent to bypass the
    // pagination linter rule because total_count comes from the response root.
    /* eslint-disable-next-line gh-paginate/require-gh-paginate */
    const { stdout } = await exec(`gh api "repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=1" --jq '.total_count'`);
    const count = parseInt(stdout.trim(), 10);
    if (Number.isNaN(count)) {
      if (verbose) {
        console.log(`[VERBOSE] /merge: Could not parse job count for workflow run ${runId} (got: "${stdout.trim()}")`);
      }
      return null;
    }
    if (verbose) {
      console.log(`[VERBOSE] /merge: Workflow run ${runId} has ${count} job(s)`);
    }
    return count;
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] /merge: Error fetching jobs for workflow run ${runId}: ${error.message}`);
    }
    return null;
  }
}

/**
 * Get the count of active (enabled) GitHub Actions workflows in a repository
 * Issue #1363: Used to distinguish between "no CI configured" and "CI hasn't started yet"
 *
 * When a repo has NO workflows, no_checks means no CI configured.
 * When a repo HAS workflows, no_checks means CI checks haven't started yet (race condition).
 *
 * Issue #1399: GitHub Pages deployment workflows (path: "dynamic/pages/...") are excluded
 * because they only run on the default branch after merge, never on PR branches. Counting
 * them as "CI workflows" causes an infinite loop waiting for check-runs that never appear.
 *
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {boolean} verbose - Whether to log verbose output
 * @returns {Promise<{count: number, hasWorkflows: boolean, workflows: Array<{id: number, name: string, state: string, path: string}>}>}
 */
export async function getActiveRepoWorkflows(owner, repo, verbose = false) {
  // Issue #1726: this function previously swallowed every error as "no workflows",
  // including GitHub API rate-limit responses. The /merge command then thought CI
  // was unconfigured and proceeded as if checks had passed — a hard failure mode
  // visible in the original case-study log where errors were thrown but the
  // process exited 0.
  //
  // Rate-limit errors are now retried inside the local exec() wrapper. After
  // retries are exhausted, the error MUST propagate so callers can decide
  // whether to abort or continue — never default to "no workflows".
  const { stdout } = await exec(`gh api "repos/${owner}/${repo}/actions/workflows" --paginate --slurp`);
  const allWorkflows = workflowInventory(JSON.parse(stdout), `${owner}/${repo}`)
    .filter(workflow => workflow.state === 'active')
    .map(workflow => ({ id: workflow.id, name: workflow.name, state: workflow.state, path: workflow.path }));

  // GitHub Pages workflows only run after merge and never produce PR check-runs.
  const workflows = allWorkflows.filter(wf => !wf.path.startsWith('dynamic/pages/'));

  if (verbose) {
    console.log(`[VERBOSE] /merge: Found ${allWorkflows.length} active workflows in ${owner}/${repo} (${workflows.length} PR-relevant after filtering out GitHub Pages deployment workflows)`);
    for (const wf of allWorkflows) {
      const filtered = wf.path.startsWith('dynamic/pages/');
      console.log(`[VERBOSE] /merge:   - ${wf.name} (${wf.id}): ${wf.state}, path=${wf.path}${filtered ? ' [excluded: GitHub Pages deployment]' : ''}`);
    }
  }

  return {
    count: workflows.length,
    hasWorkflows: workflows.length > 0,
    workflows,
  };
}

// Issue #1690: Re-export CI signal helpers from separate module to keep this file under 1500 lines
import { getCommitDate, checkPreviousPRCommitsHadCI, checkWorkflowsHavePRTriggers } from './ci-signals.mjs';
export { getCommitDate, checkPreviousPRCommitsHadCI, checkWorkflowsHavePRTriggers };

// Issue #1341: Re-export post-merge CI functions from separate module
// Issue #1807: getPRStatus is used by the sequential auto-resolve pass to poll PR lifecycle state.
import { waitForCommitCI, checkBranchCIHealth, getMergeCommitSha, getPRStatus } from './ci.mjs';
export { waitForCommitCI, checkBranchCIHealth, getMergeCommitSha, getPRStatus };

import { getAllActiveRepoRuns, waitForAllRepoActions, checkCIConsensus, checkAllPRCommitsCI, getPRCommitShas, getActivePRWorkflowRuns } from './repo-actions.mjs'; // Issue #1503, #1712
export { getAllActiveRepoRuns, waitForAllRepoActions, checkCIConsensus, checkAllPRCommitsCI, getPRCommitShas, getActivePRWorkflowRuns };

export default {
  READY_LABEL,
  checkReadyLabelExists,
  createReadyLabel,
  checkLabelPermissions,
  ensureReadyLabel,
  fetchReadyPullRequests,
  fetchReadyIssuesWithPRs,
  getAllReadyPRs,
  syncReadyTags, // Issue #1367: Sync 'ready' tags between linked PRs and issues
  checkPRCIStatus,
  checkPRMergeable,
  checkMergePermissions,
  mergePullRequest,
  waitForCI,
  parseRepositoryUrl,
  getActiveBranchRuns, // Issue #1307: New exports for target branch CI waiting
  waitForBranchCI,
  getDefaultBranch,
  // Issue #1314: Billing limit detection and enhanced CI status and re-run capabilities
  getCheckRunAnnotations,
  getRepoVisibility,
  checkForBillingLimitError,
  BILLING_LIMIT_ERROR_PATTERN,
  getDetailedCIStatus,
  rerunWorkflowRun,
  cancelWorkflowRun, // Issue #4048
  rerunFailedJobs,
  getWorkflowRunsForSha,
  getWorkflowRunJobsCount, // Issue #1690: detect invalid workflow files (no jobs created)
  waitForCommitCI,
  checkBranchCIHealth,
  getMergeCommitSha,
  getPRStatus, // Issue #1807: sequential auto-resolve PR lifecycle polling
  getActiveRepoWorkflows,
  getCommitDate,
  checkPreviousPRCommitsHadCI,
  checkWorkflowsHavePRTriggers,
  getLinkedPRsFromTimeline,
  getAllActiveRepoRuns,
  waitForAllRepoActions,
  checkCIConsensus, // Issue #1503
  getActivePRWorkflowRuns, // Issue #1712: list active runs across ALL PR commits
};
