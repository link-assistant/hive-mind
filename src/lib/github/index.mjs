#!/usr/bin/env node
import { completeGitOutput } from '../git/verified-output.mjs';
import { readLogVisibility } from './logs/visibility.mjs';
import { notePublishedLog } from '../../recovery/terminal.mjs';
import { probeCommand } from '../runtime/probe-deadline.mjs';
import { interruptibleDelay } from '../runtime/interruptible-sleep.mjs';
import { repositoryUrl as hostingRepositoryUrl, pullUrlFor as hostingPullUrl, issueUrlFor as hostingIssueUrl } from '../git-hosting/context.mjs';
import { currentHost } from '../git-hosting/context.mjs';
import { getProvider } from '../git-hosting/index.mjs';
import { parseUrl as parseGitHubUrl } from '../git-hosting/urls.mjs';
import { effectiveThinking } from '../agents/effective-thinking.mjs';
import { ensureUseM } from '../runtime/modules/use-m-bootstrap.mjs';
// GitHub-related utility functions. Check if use is already defined (when imported from solve.mjs), if not, fetch it (when running standalone)
if (typeof globalThis.use === 'undefined') await ensureUseM();
// Use command-stream for consistent $ behavior. Issue #3552: every `gh`/network
// git call made with `$` goes through the shared GitHub retry loop.
const { $: rawDollar$ } = await use('command-stream');
import { log, maskToken, cleanErrorMessage, isENOSPC, ghCmdRetry } from '../../lib.mjs';
import { reportError } from '../telemetry/sentry.mjs';
import { githubLimits, timeouts } from '../config/config.mjs';
import { batchCheckPullRequestsForIssues as batchCheckPRs, batchCheckArchivedRepositories as batchCheckArchived } from './batch.mjs';
import { isSafeToken, isHexInSafeContext, getGitHubTokensFromFiles, getGitHubTokensFromCommand, sanitizeOutput, sanitizeLogContent, sanitizeForPublication, writeSanitizedPublicationFile, describeCredentialSanitizationFailure } from '../logging/sanitize/token-sanitization.mjs';
export { isSafeToken, isHexInSafeContext, getGitHubTokensFromFiles, getGitHubTokensFromCommand, sanitizeOutput, sanitizeLogContent, sanitizeForPublication, writeSanitizedPublicationFile }; // Re-export for backward compatibility
import { uploadLogWithGhUploadLog } from './logs/log-upload.mjs';
import { publishLogToPullRequestBranch } from './logs/log-upload-branch.mjs';
import { getActiveDevelopmentLogRepositoryPath } from './logs/development-log.finalize.mjs';
import { forgetLogUploadFailureReports, formatLogLinkLines, formatLogLocationConsoleLines, postLogUploadFailureComment } from './logs/log-upload-failure.mjs'; // Issue #2301, #2400
import { recordLogAttached, rememberLogUsage, withLatestLogUsage } from '../logging/attach-state.mjs'; // Issue #2563
import { noteUploadedLogSize, statLogSize } from './logs/log-upload-snapshot.mjs'; // Issue #4091
import { emitSolveProgress, getLastSolveProgress } from '../cli/solve/progress.mjs'; // Issue #4091
// Issue #2189: bracket the log-upload phase with resource samples. The incident
// log's last sample was `after_agent`, ten minutes before the heap OOM, so the
// phase that actually died left no telemetry at all.
import { recordResourceSnapshot, RESOURCE_PHASE_LOG_UPLOAD_START, RESOURCE_PHASE_LOG_UPLOAD_END } from '../cli/solve/resource-sampling.mjs';
import { formatResetTimeWithRelative } from '../limits/usage-limit.mjs'; // See: https://github.com/link-assistant/hive-mind/issues/1236
// Import model info helpers (Issue #1225)
import { isAntigravityTool } from '../agents/antigravity/runtime.mjs';
import { getToolDisplayName, getModelInfoForComment } from '../../models/index.mjs';
import { getObservedModelIds } from '../models/observed-models.mjs'; // Issue #2840
export { getToolDisplayName }; // Re-export for use by other modules
import { buildBudgetStatsString } from '../agents/claude/runtime/budget-stats.mjs';
import { hideCompactionSettings } from '../logging/compaction-report.mjs';
import { buildCostInfoString, isFreeModelPricing } from './cost-info.mjs';
export { buildCostInfoString };
// #1756: route gh exec calls through transient + rate-limit retry wrapper
import { execGhWithRetry, wrapDollarWithGhRetry } from './rate-limit.mjs';
const $ = wrapDollarWithGhRetry(rawDollar$);
import { QUIET_PROBE } from '../runtime/quiet-probe.mjs'; // issues #2130, #2135: keep read-only probe payloads out of the attached log
// Issue #4221: ghPrView, ghIssueView and detectRepositoryVisibility also run in the
// Telegram bot (/solve pre-checks, /log, /terminal_watch), so a stalled request
// must fail instead of hanging the command (require-exec-timeout, issue #3206).
const BOT_GH_QUERY_TIMEOUT_MS = 60_000;
import { isInstallationToken, repositoryWriteAccess } from './repositories/write-access.mjs';
import { buildGitHubPullRequestUrl, buildGitHubPullRequestUrlOrNull, isGitHubUrlType, normalizeGitHubUrl } from './urls/url-parser.mjs';
export { buildGitHubPullRequestUrl, buildGitHubPullRequestUrlOrNull, isGitHubUrlType, normalizeGitHubUrl, parseGitHubUrl };
// Issue #1625: Named marker constants (single source of truth) + in-memory tracking for tool-posted comments. See lib/github/comments/tool-comments.mjs for design.
import { SOLUTION_DRAFT_LOG_MARKER, SOLUTION_DRAFT_FAILED_MARKER, SOLUTION_DRAFT_FINISHED_WITH_ERRORS_MARKER, USAGE_LIMIT_REACHED_MARKER, NOW_WORKING_SESSION_IS_ENDED_MARKER, postTrackedComment, buildSessionEndFooter, monitoringFollowsSession } from './comments/tool-comments.mjs';
export const maskGitHubToken = maskToken; // Alias for backward compatibility
export const escapeCodeBlocksInLog = logContent => logContent.replace(/```/g, '\\`\\`\\`'); // Escape ``` in logs
// Issue #2189: the old "too large" message always rendered megabytes, so a 200 KB
// log that still could not be inlined was reported as "0MB". Report the unit that
// actually carries information.
export const formatLogSizeForHumans = bytes => {
  const size = Number(bytes) || 0;
  return size >= 1024 * 1024 ? `${Math.round(size / 1024 / 1024)}MB` : `${Math.round(size / 1024)}KB`;
};
const buildIssueFailureActionSection = targetType => {
  if (targetType !== 'issue') return '';
  return `

### What you can do
- Resolve the repository, account, permissions, or environment problem described above, then rerun the solver.
- Repository owner or Hive Mind administrator path: handle manual recreation or fix of the repository when the required action is outside the requester access.
- Repository deletion can require a separate GitHub account or token with repository deletion permission; Hive Mind does not rely on that permission by default.`;
};
const normalizeFailureActionSection = section => {
  const text = section || '';
  if (!text) return '';
  return text.startsWith('\n') ? text : `\n\n${text}`;
};
export const checkFileInBranch = async (owner, repo, fileName, branchName) => {
  try {
    // Issue #2130: this is an existence probe, and "absent" is the answer the caller is usually looking for. Mirroring the command would print the whole contents payload on a hit and `gh: Not Found (HTTP 404)` on a miss, which reads as a failure in the log even though nothing went wrong.
    const result = await $(QUIET_PROBE)`gh api repos/${owner}/${repo}/contents/${fileName}?ref=${branchName}`;
    return result.code === 0;
  } catch (error) {
    // File doesn't exist or access error - this is expected behavior
    if (global.verboseMode) {
      reportError(error, {
        context: 'check_file_in_branch',
        level: 'debug',
        owner,
        repo,
        fileName,
        branchName,
      });
    }
    return false;
  }
};
// Helper function to check GitHub permissions and warn about missing scopes
export const checkGitHubPermissions = async () => {
  const host = currentHost();
  if (host.name !== 'github') {
    const result = await getProvider().checkAuth();
    await log(result.authenticated ? `✅ ${host.displayName} authentication: OK` : `❌ ${host.displayName} authentication failed: ${result.error}`);
    return result.authenticated;
  }
  try {
    await log('\n🔐 Checking GitHub authentication and permissions...');
    // Get auth status including token scopes. Issue #2130: capture without mirroring - the parsed summary below is what belongs in the log, not gh's raw account/token/scope block.
    const authStatusResult = await $(QUIET_PROBE)`gh auth status 2>&1`;
    const authOutput = authStatusResult.stdout.toString() + authStatusResult.stderr.toString();
    if (authStatusResult.code !== 0 || authOutput.includes('not logged into any GitHub hosts')) {
      await log('❌ GitHub authentication error: Not logged in', { level: 'error' });
      await log('   To fix this, run: gh auth login', { level: 'error' });
      return false;
    }
    await log('✅ GitHub authentication: OK');
    // Parse the auth status output to extract token scopes
    const scopeMatch = authOutput.match(/Token scopes:\s*(.+)/);
    if (!scopeMatch) {
      // Issue #4221: installation tokens (ghs_, the Actions GITHUB_TOKEN) and
      // fine-grained PATs carry permissions, not OAuth scopes, so gh prints no
      // "Token scopes" line. That is expected, not a warning.
      if (isInstallationToken() || /Token:\s*(ghs_|github_pat_)/.test(authOutput)) {
        await log('ℹ️  Token scopes: not applicable (installation token or fine-grained token; access comes from its granted permissions)');
        return true;
      }
      await log('⚠️  Warning: Could not determine token scopes from auth status', { level: 'warning' });
      return true; // Continue despite not being able to check scopes
    }
    // Extract individual scopes from the format: 'scope1', 'scope2', 'scope3'
    const scopeString = scopeMatch[1];
    const scopes = scopeString.match(/'([^']+)'/g)?.map(s => s.replace(/'/g, '')) || [];
    await log(`📋 Token scopes: ${scopes.join(', ')}`);
    // Check for important scopes and warn if missing
    const warnings = [];
    if (!scopes.includes('workflow')) {
      warnings.push({
        scope: 'workflow',
        issue: 'Cannot push changes to .github/workflows/ directory',
        solution: 'Run: gh auth refresh -h github.com -s workflow',
      });
    }
    if (!scopes.includes('repo')) {
      warnings.push({
        scope: 'repo',
        issue: 'Limited repository access (may not be able to create PRs or push to private repos)',
        solution: 'Run: gh auth refresh -h github.com -s repo',
      });
    }
    // Display warnings
    if (warnings.length > 0) {
      await log('\n⚠️  Permission warnings detected:', { level: 'warning' });
      for (const warning of warnings) {
        await log(`\n   Missing scope: '${warning.scope}'`, { level: 'warning' });
        await log(`   Impact: ${warning.issue}`, { level: 'warning' });
        await log(`   Solution: ${warning.solution}`, { level: 'warning' });
      }
      await log('\n   💡 You can continue, but some operations may fail due to insufficient permissions.', {
        level: 'warning',
      });
      await log("   💡 To avoid issues, it's recommended to refresh your authentication with the missing scopes.", {
        level: 'warning',
      });
    } else {
      await log('✅ All required permissions: Available');
    }
    return true;
  } catch (error) {
    await log(`⚠️  Warning: Could not check GitHub permissions: ${maskToken(error.message || error.toString())}`, {
      level: 'warning',
    });
    await log('   Continuing anyway, but some operations may fail if permissions are insufficient', {
      level: 'warning',
    });
    return true; // Continue despite permission check failure
  }
};
/** Check if user has write permissions to repo. Fails early if --fork not used. */
export const checkRepositoryWritePermission = async (owner, repo, options = {}) => {
  const { useFork = false, issueUrl = '', initializingEmptyRepository = false } = options;
  // Skip check if fork mode is enabled - user will work in their own fork
  if (useFork) {
    await log('✅ Repository access check: Skipped (fork mode enabled)', { verbose: true });
    return true;
  }
  try {
    await log('🔍 Checking repository write permissions...');
    // Use GitHub API to check repository permissions (issue #1536: retry on network errors)
    const permResult = await ghCmdRetry(() => $(QUIET_PROBE)`gh api repos/${owner}/${repo} --jq .permissions`, { retryTruncatedReply: true, label: `write perms ${owner}/${repo}` });
    if (permResult.code !== 0) {
      // API call failed - might be a private repo or network issue
      const errorOutput = (permResult.stderr?.toString() ? permResult.stderr.toString() : '') + (permResult.stdout?.toString() ? permResult.stdout.toString() : '');
      // If it's a 404, the repo doesn't exist or we don't have read access
      if (errorOutput.includes('404') || errorOutput.includes('Not Found')) {
        await log('❌ Repository not found or no access', { level: 'error' });
        await log(`   Repository: ${owner}/${repo}`, { level: 'error' });
        return false;
      }
      // For other errors, warn but continue (repo might still be accessible)
      await log(`⚠️  Warning: Could not check repository permissions: ${cleanErrorMessage(errorOutput)}`, {
        level: 'warning',
      });
      return !initializingEmptyRepository;
    }
    // Parse permissions
    const permissions = JSON.parse(permResult.stdout.toString().trim());
    // Check if user has push (write) access
    const hasWriteAccess = repositoryWriteAccess(permissions);
    if (hasWriteAccess === null) {
      if (initializingEmptyRepository && !isInstallationToken()) return false;
      await log('ℹ️ User roles do not establish token write access; GitHub will enforce token permissions on write');
      return true;
    }
    if (hasWriteAccess) {
      await log('✅ Repository write access: Confirmed');
      return true;
    }
    if (initializingEmptyRepository) return false;
    // No write access - provide helpful error message
    await log('');
    await log('❌ NO WRITE ACCESS TO REPOSITORY', { level: 'error' });
    await log('');
    await log(`   Repository: ${owner}/${repo}`, { level: 'error' });
    await log(`   Your permissions: ${JSON.stringify(permissions)}`, { level: 'error' });
    await log('');
    await log('   ⚠️  You cannot push changes to this repository.', { level: 'error' });
    await log('   This would waste AI tokens processing a solution that cannot be uploaded.', { level: 'error' });
    await log('');
    await log('   📋 SOLUTIONS:', { level: 'error' });
    await log('');
    await log('   ✅ RECOMMENDED: Use the --fork option', { level: 'error' });
    await log('      This will automatically:', { level: 'error' });
    await log('      • Create or use your existing fork', { level: 'error' });
    await log('      • Push changes to your fork', { level: 'error' });
    await log('      • Create a PR from your fork to the original repository', { level: 'error' });
    await log('');
    // Get current user to suggest their fork
    try {
      const userResult = await $(QUIET_PROBE)`gh api user --jq .login`;
      if (userResult.code === 0) {
        const currentUser = userResult.stdout.toString().trim();
        await log('      Run this command:', { level: 'error' });
        await log(`      solve ${issueUrl} --fork`, { level: 'error' });
        await log('');
        await log(`      Your fork will be: ${currentUser}/${repo}`, { level: 'error' });
      }
    } catch {
      // Ignore user lookup errors
    }
    await log('');
    await log('   Alternative: Request collaborator access', { level: 'error' });
    await log('      Ask the repository owner to add you as a collaborator:', { level: 'error' });
    await log(`      ${hostingRepositoryUrl(owner, repo)}/settings/access`, { level: 'error' });
    await log('');
    return false;
  } catch (error) {
    reportError(error, {
      context: 'check_repository_write_permission',
      owner,
      repo,
      operation: 'verify_write_access',
    });
    // On unexpected errors, warn but allow to continue (better than blocking)
    await log(`⚠️  Warning: Error checking repository permissions: ${cleanErrorMessage(error)}`, { level: 'warning' });
    if (initializingEmptyRepository) return false;
    await log('   Continuing anyway - will fail later if permissions are insufficient', { level: 'warning' });
    return true;
  }
};
/**
 * Check if maintainer can modify (push to) a pull request from a fork
 * This checks the 'maintainer_can_modify' field which indicates if the PR author
 * has enabled "Allow edits by maintainers" checkbox
 * @param {string} owner - Repository owner (upstream repo)
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @returns {Promise<{canModify: boolean, forkOwner: string|null, forkRepo: string|null}>}
 */
export const checkMaintainerCanModifyPR = async (owner, repo, prNumber) => {
  try {
    await log('🔍 Checking if maintainer can modify PR...', { verbose: true });
    // Use GitHub API to check PR details including maintainer_can_modify
    const prResult = await $(QUIET_PROBE)`gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '{maintainer_can_modify: .maintainer_can_modify, head: .head}'`;
    if (prResult.code !== 0) {
      const errorOutput = (prResult.stderr?.toString() ? prResult.stderr.toString() : '') + (prResult.stdout?.toString() ? prResult.stdout.toString() : '');
      await log(`⚠️  Warning: Could not check maintainer_can_modify: ${cleanErrorMessage(errorOutput)}`, {
        level: 'warning',
      });
      return { canModify: false, forkOwner: null, forkRepo: null };
    }
    // Parse PR data
    const prData = JSON.parse(prResult.stdout.toString().trim());
    const canModify = prData.maintainer_can_modify === true;
    const forkOwner = prData.head?.user?.login || prData.head?.repo?.owner?.login || null;
    const forkRepo = prData.head?.repo?.name || null;
    if (canModify) {
      await log('✅ Maintainer can modify: YES (contributor enabled "Allow edits by maintainers")', { verbose: true });
      if (forkOwner && forkRepo) {
        await log(`   Fork: ${forkOwner}/${forkRepo}`, { verbose: true });
      }
    } else {
      await log('ℹ️  Maintainer can modify: NO (contributor has not enabled "Allow edits by maintainers")', {
        verbose: true,
      });
    }
    return { canModify, forkOwner, forkRepo };
  } catch (error) {
    reportError(error, {
      context: 'check_maintainer_can_modify_pr',
      owner,
      repo,
      prNumber,
      operation: 'check_maintainer_modify_permission',
    });
    await log(`⚠️  Warning: Error checking maintainer_can_modify: ${cleanErrorMessage(error)}`, { level: 'warning' });
    return { canModify: false, forkOwner: null, forkRepo: null };
  }
};
/**
 * Post a comment on a PR asking the contributor to enable "Allow edits by maintainers"
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @param {number} prNumber - Pull request number
 * @returns {Promise<boolean>} True if comment was posted successfully
 */
export const requestMaintainerAccess = async (owner, repo, prNumber) => {
  try {
    await log('📝 Posting comment to request maintainer access...', { verbose: true });
    const commentBody = `Hello! 👋
I'm a maintainer trying to help with this PR, but I need access to push changes directly to your fork.
Could you please enable the **"Allow edits by maintainers"** checkbox? This will let me push updates directly to this PR.
**How to enable it:**
1. Go to the bottom of this PR page
2. Find the "Allow edits by maintainers" checkbox in the sidebar (on the right side)
3. Check the box ✅
Alternatively, you can enable it when creating/editing the PR. See: https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/allowing-changes-to-a-pull-request-branch-created-from-a-fork
Thank you! 🙏`;
    // Issue #1625: track this comment so it's not counted as AI-authored by --auto-attach-solution-summary. The "Allow edits by maintainers" phrase embedded above matches MAINTAINER_ACCESS_REQUEST_MARKER as a fallback if the ID capture fails.
    const posted = await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: commentBody });
    if (posted.ok) {
      await log(`✅ Comment posted successfully${posted.commentId ? ` (id=${posted.commentId})` : ''}`, { verbose: true });
      return true;
    } else {
      await log(`⚠️  Warning: Failed to post comment: ${cleanErrorMessage(posted.stderr?.toString() || 'unknown error')}`, { level: 'warning' });
      return false;
    }
  } catch (error) {
    reportError(error, {
      context: 'request_maintainer_access',
      owner,
      repo,
      prNumber,
      operation: 'post_comment_request_access',
    });
    await log(`⚠️  Warning: Error posting comment: ${cleanErrorMessage(error)}`, { level: 'warning' });
    return false;
  }
};
export const selectLogUploadUrl = ({ uploadResult, isPublicRepo }) => {
  if (!uploadResult?.success) return null;
  const chunks = Number.isFinite(uploadResult.chunks) ? uploadResult.chunks : 1;
  const rawUrl = uploadResult.rawUrl || null;
  const pageUrl = uploadResult.url || null;
  const canUseRawUrl = chunks === 1 && rawUrl && (isPublicRepo || uploadResult.type !== 'repository');
  return canUseRawUrl ? rawUrl : pageUrl;
};
const isUsableLogUrl = value => typeof value === 'string' && /^https:\/\/[^\s)]+$/u.test(value);
const getLogUploadTerminalStatus = ({ errorMessage, errorDuringExecution, isUsageLimit }) => {
  if (errorMessage) return { emoji: '📎', label: 'Failure log' };
  if (errorDuringExecution) return { emoji: '📎', label: 'Finished-with-errors log' };
  if (isUsageLimit) return { emoji: '📎', label: 'Usage-limit execution log' };
  return { emoji: '✅', label: 'Solution draft log' };
};
/**
 * The usage-limit part shared by the inline and uploaded log comments.
 *
 * Issue #2492: says once how the session continues. The italic footer repeated
 * the "How to Continue" line and "Limit Type: Usage limit exceeded" repeated the
 * heading.
 */
export const buildUsageLimitSummary = ({ toolName, limitResetTime, sessionId, resumeCommand, isAutoResumeEnabled, autoResumeMode }) => {
  if (isAutoResumeEnabled && /codex/i.test(toolName)) {
    const action = autoResumeMode === 'restart' ? 'restart with fresh context' : 'resume with the previous context';
    const estimate = limitResetTime ? formatResetTimeWithRelative(limitResetTime, global.limitTimezone || null) : null;
    return '## ⏳ ' + USAGE_LIMIT_REACHED_MARKER + '\n\nWaiting for verified Codex access. The task will ' + action + ' once a fresh quota check succeeds.' + (estimate ? ' Reset estimate ' + estimate + '.' : ' Reset time unknown.');
  }
  let summary = `## ⏳ ${USAGE_LIMIT_REACHED_MARKER}\n\nThe ${toolName} usage limit was reached, so this session stopped.`;
  const details = [];
  // Shows "in 14m (Feb 6, 3:00 PM UTC)" instead of just "4:00 PM" (issue #1236)
  if (limitResetTime) details.push(`- **Reset Time**: ${formatResetTimeWithRelative(limitResetTime, global.limitTimezone || null) || limitResetTime}`);
  if (sessionId) details.push(`- **Session ID**: ${sessionId}`);
  if (details.length) summary += `\n\n${details.join('\n')}`;
  summary += '\n\n### 🔄 How to Continue\n';
  // Auto-resume/auto-restart shows the automatic continuation instead of CLI commands (issue #1152)
  if (isAutoResumeEnabled) {
    return summary + (autoResumeMode === 'restart' ? '**Auto-restart is enabled.** The session will restart (fresh context) when the limit resets.' : '**Auto-resume is enabled.** The session will resume (previous context kept) when the limit resets.');
  }
  summary += limitResetTime ? `Once the limit resets at **${limitResetTime}**, ` : 'Once the limit resets, ';
  if (resumeCommand) return summary + `you can resume this session by running:\n\`\`\`bash\n${resumeCommand}\n\`\`\``;
  if (sessionId) return summary + `you can resume this session using session ID: \`${sessionId}\``;
  return summary + 'you can retry the operation.';
};
/**
 * Build the inline `--attach-logs` comment body — the variant that embeds the
 * whole transcript inside a `<details>` block.
 *
 * Issue #2189: extracted from attachLogToGitHub so that it is only ever called
 * for a log small enough to inline. Previously the body was assembled
 * unconditionally — including reading, sanitizing and escaping the log — and
 * then discarded when the size check downstream routed the log to gh-upload-log
 * anyway. On a 134 MB transcript that discarded pre-work alone exhausted V8's
 * old space and killed the run.
 *
 * @param {object} params - Everything the four comment shapes interpolate
 * @param {string} params.logContent - Already sanitized and markdown-escaped log
 * @param {number} params.logSizeBytes - Size of the log on disk, for the summary line
 * @returns {string} Markdown comment body
 */
function buildInlineLogComment({ logContent, logSizeBytes, targetType, customTitle, sessionType, sessionId, errorMessage, errorDuringExecution, isUsageLimit, limitResetTime, toolName, resumeCommand, isAutoResumeEnabled, autoResumeMode, modelInfoString, budgetStats, costInfo, failureAction, sessionEndFooter = buildSessionEndFooter() }) {
  let logComment;
  // Usage limit comments should be shown whenever isUsageLimit is true, regardless of whether a generic errorMessage is provided.
  if (isUsageLimit) {
    // Usage limit error format - separate from general failures
    logComment = buildUsageLimitSummary({ toolName, limitResetTime, sessionId, resumeCommand, isAutoResumeEnabled, autoResumeMode });
    logComment += `${modelInfoString}

<details>
<summary>Click to expand execution log (${Math.round(logSizeBytes / 1024)}KB)</summary>

\`\`\`
${logContent}
\`\`\`

</details>`;
  } else if (errorMessage) {
    // Failure log format (non-usage-limit errors)
    logComment = `## 🚨 ${SOLUTION_DRAFT_FAILED_MARKER}
The automated solution draft encountered an error:
\`\`\`
${errorMessage}
\`\`\`${failureAction}${modelInfoString}

<details>
<summary>Click to expand failure log (${Math.round(logSizeBytes / 1024)}KB)</summary>

\`\`\`
${logContent}
\`\`\`

</details>

---
*${NOW_WORKING_SESSION_IS_ENDED_MARKER}, feel free to review and add any feedback on the solution draft.*`;
  } else if (errorDuringExecution) {
    // Issue #1088: "Finished with errors" format - work may have been completed but errors occurred
    logComment = `## ⚠️ ${SOLUTION_DRAFT_FINISHED_WITH_ERRORS_MARKER}
This log file contains the complete execution trace of the AI ${targetType === 'pr' ? 'solution draft' : 'analysis'} process.${costInfo}${budgetStats}${modelInfoString}

> **Note**: The session encountered errors during execution, but some work may have been completed. Please review the changes carefully.

<details>
<summary>Click to expand solution draft log (${Math.round(logSizeBytes / 1024)}KB)</summary>

\`\`\`
${logContent}
\`\`\`

</details>

---
${sessionEndFooter}`;
  } else {
    // Determine title based on session type (Issue #1152) Issue #1625: Every title variant embeds SOLUTION_DRAFT_LOG_MARKER so the filter in checkForAiCreatedComments matches every variant with a single substring check against the centralized marker constant.
    let title = customTitle;
    let sessionNote = '';
    if (sessionType === 'auto-resume') {
      title = `🔄 ${SOLUTION_DRAFT_LOG_MARKER} (auto resume on limit reset)`;
      sessionNote = '\n\n**Note**: This session was automatically resumed after a usage limit reset, with the previous context preserved.';
    } else if (sessionType === 'auto-restart') {
      title = `🔄 ${SOLUTION_DRAFT_LOG_MARKER} (auto restart on limit reset)`;
      sessionNote = '\n\n**Note**: This session was automatically restarted after a usage limit reset (fresh start).';
    } else if (sessionType === 'resume') {
      title = `🔄 ${SOLUTION_DRAFT_LOG_MARKER} (Resumed)`;
      sessionNote = '\n\n**Note**: This session was manually resumed using the --resume flag.';
    }
    logComment = `## ${title}
This log file contains the complete execution trace of the AI ${targetType === 'pr' ? 'solution draft' : 'analysis'} process.${costInfo}${budgetStats}${modelInfoString}${sessionNote}

<details>
<summary>Click to expand solution draft log (${Math.round(logSizeBytes / 1024)}KB)</summary>

\`\`\`
${logContent}
\`\`\`

</details>

---
${sessionEndFooter}`;
  }
  return logComment;
}
/**
 * Issue #4087: what the most recent {@link attachLogToGitHub} call left on its
 * target. `failureCommentPosted` is true when a "Solution Draft Failed" comment
 * for the session error reached it: either the log comment itself, or the
 * "Log Upload Failed" comment, which carries the same heading and error. The
 * auto-restart loop then does not repeat that error in a stop comment.
 */
let lastLogAttachOutcome = { attached: false, failureCommentPosted: false };
export const getLastLogAttachOutcome = () => ({ ...lastLogAttachOutcome });

// Remember a lost log comment response across the final upload safety net.
const uncertainLogComments = new Set();
const pendingLogComments = new Map();

/**
 * Attach the session log to a pull request or issue.
 *
 * Issue #2301: also records whether the most recent attempt failed. In
 * link-foundation/meta-language#196 an early iteration's log was attached and
 * the failing iteration's log was not, yet the session ended with "logs already
 * attached", because only "some log was attached at some point" was tracked.
 * @returns {Promise<boolean>} Whether the log was attached.
 */
export async function attachLogToGitHub(options) {
  // The monitor owns the editable warning and its delivery state. Return
  // only the sanitized attachment links, without advancing solver log coverage.
  if (options.memoryAttachment) return attachLogToGitHubOnce(options);
  // The safety net can run immediately after a lost POST reply. Do not send
  // the same session log again when the first comment may already exist.
  const coveredSessions = global.aiSessionsFinished || 0;
  const key = JSON.stringify([currentHost().name, options.owner, options.repo, options.targetType, String(options.targetNumber), options.logFile, coveredSessions]);
  if (uncertainLogComments.has(key)) {
    await options.log('⚠️  Previous log delivery is unconfirmed. Skipping a possible duplicate.');
    return false;
  }
  const pendingKey = JSON.stringify([key, options.sessionId, options.errorMessage, options.isUsageLimit, options.leadingSection, options.customTitle, options.monitoringContinues]);
  if (pendingLogComments.has(pendingKey)) return pendingLogComments.get(pendingKey);
  const job = attachSessionLog(options, key, coveredSessions);
  pendingLogComments.set(pendingKey, job);
  try {
    return await job;
  } finally {
    pendingLogComments.delete(pendingKey);
  }
}

async function attachSessionLog(options, key, coveredSessions) {
  // Issue #2563: every upload renders cost estimation, context and tokens usage and models used, also when its caller has no usage data.
  rememberLogUsage(options);
  lastLogAttachOutcome = { attached: false, failureCommentPosted: false };
  const outcome = { uploadFailureCommentPosted: false, key };
  const snapshot = withLatestLogUsage(options);
  // Issue #4091: the size this upload covers (an interrupt uploads only what came after it), and a phase marker for the Telegram status.
  const coveredBytes = options?.logFile ? await statLogSize(options.logFile) : null;
  const progress = getLastSolveProgress();
  if (progress && !['waiting-limits', 'verifying', 'sleeping', 'finished'].includes(progress.phase)) emitSolveProgress({ phase: 'uploading-log', since: new Date().toISOString() });
  const attached = await attachLogToGitHubOnce(snapshot, outcome);
  if (attached === true && coveredBytes != null) noteUploadedLogSize(options.logFile, coveredBytes);
  if (attached === true) recordLogAttached(global, coveredSessions);
  if (coveredSessions !== (global.aiSessionsFinished || 0)) return attached;
  lastLogAttachOutcome = { attached: attached === true, failureCommentPosted: Boolean(options?.errorMessage) && !options?.isUsageLimit && (attached === true || outcome.uploadFailureCommentPosted) };
  global.latestLogAttachFailed = attached !== true;
  // Issue #2400: once the log is attached, a later failure is news again.
  if (attached === true) forgetLogUploadFailureReports(options);
  return attached;
}

async function attachLogToGitHubOnce(options, outcome = {}) {
  const fs = (await use('fs')).promises;
  const {
    logFile,
    targetType,
    targetNumber,
    owner,
    repo,
    $,
    log,
    verbose = false,
    errorMessage,
    customTitle = `🤖 ${SOLUTION_DRAFT_LOG_MARKER}`,
    sessionId = null,
    tempDir = null,
    anthropicTotalCostUSD = null,
    isUsageLimit = false,
    limitResetTime = null,
    toolName = 'AI tool',
    resumeCommand = null,
    isAutoResumeEnabled = false, // Issue #1152: Whether auto-resume/auto-restart is enabled
    autoResumeMode = 'resume', // 'resume' or 'restart'
    sessionType = 'new', // Issue #1152: 'new', 'resume', 'auto-resume', 'auto-restart'
    publicPricingEstimate = null, // Agent tool pricing support
    pricingInfo = null,
    errorDuringExecution = false, // Issue #1088
    requestedModel = null, // Issue #1225: The --model flag value
    argv = null, // Issue #1949: parsed CLI args, used to derive the effective thinking level for the comment
    thinkingInfo = null, // Issue #1949: fallback for callers without execution arguments
    tool = null, // The tool used (claude, agent, opencode, codex)
    resultModelUsage = null, // Issue #1454
    budgetStatsData = null, // Issue #1491: budget stats for comment
    failureActionSection = null,
    leadingSection = null, // Issue #2563: e.g. the auto-merge held-back notice, published in the same comment as the log
    recordResources = recordResourceSnapshot, // Issue #2189: injectable for tests
    uploadRetryDelaysMs = null, // Issue #2301: override the upload retry backoff (tests)
  } = options;
  // Issue #4091: a pull request that is still monitored afterwards is not told the working session ended.
  const monitoringContinues = targetType === 'pr' && !errorMessage && !isUsageLimit && (options.monitoringContinues ?? monitoringFollowsSession());
  const sessionEndFooter = isUsageLimit && isAutoResumeEnabled ? '' : buildSessionEndFooter({ monitoringContinues });
  const targetName = targetType === 'pr' ? 'Pull Request' : 'Issue';
  let uploadPhaseEntered = false;
  async function sampleUpload(phase, label) {
    try {
      await recordResources({ phase, log, label });
    } catch {
      // A diagnostic sink can itself fail, including the logger used for samples.
      try {
        await log(`  Resource sample unavailable for ${phase}`, { verbose: true });
      } catch {
        // Keep the upload receipt authoritative when both diagnostics fail.
      }
    }
  }
  // Issue #2301: every path that leaves the pull request without the log says so there, instead of posting nothing.
  const failureAction = normalizeFailureActionSection(failureActionSection ?? buildIssueFailureActionSection(targetType));
  const failureReport = { logSizeBytes: 0, isPublic: false, attempts: null, failureAction: errorMessage ? failureAction : '' };
  const reportUploadFailure = async failureReason => {
    if (options.memoryAttachment) return false;
    const posted = await postLogUploadFailureComment({ $, owner, repo, targetNumber, targetType, log, errorMessage, failureReason, logFile, sessionEndFooter, ...failureReport });
    if (posted === true) outcome.uploadFailureCommentPosted = true; // Issue #4087
    return posted;
  };
  try {
    // Issue #1212: Check disk space before attempting log upload (100MB minimum)
    try {
      const { checkDiskSpace } = await import('../../memory-check.mjs');
      const diskCheck = await checkDiskSpace(100, { log: async () => {} });
      if (!diskCheck.success) {
        await log(`  ❌ Insufficient disk space for log upload (${diskCheck.availableMB}MB available, 100MB required). Free disk space and retry.`);
        failureReport.logSizeBytes = (await fs.stat(logFile).catch(() => null))?.size || 0;
        if (failureReport.logSizeBytes > 0) await reportUploadFailure(`Insufficient disk space for the log upload: ${diskCheck.availableMB}MB available, 100MB required.`);
        return false;
      }
    } catch {
      /* disk check failure is non-fatal — continue to actual operation */
    }
    // Check if log file exists and is not empty
    const logStats = await fs.stat(logFile);
    if (logStats.size === 0) {
      await log('  ⚠️  Log file is empty, skipping upload');
      return false;
    }
    failureReport.logSizeBytes = logStats.size;
    // Issue #2189: sample resources on the way in and on the way out of the
    // upload, tagged with the log size, so a future post-mortem can see the V8
    // heap climbing against its own limit instead of guessing from a machine
    // that still had 10 GB of RAM free.
    uploadPhaseEntered = true;
    await sampleUpload(RESOURCE_PHASE_LOG_UPLOAD_START, `log upload start, ${formatLogSizeForHumans(logStats.size)} log`);
    // Issue #1173: gh-upload-log handles large files; skip inline comment for files > fileMaxSize
    const useLargeFileMode = logStats.size > githubLimits.fileMaxSize;
    if (useLargeFileMode && verbose) {
      await log(`  📁 Large log file (${Math.round(logStats.size / 1024 / 1024)}MB), will use gh-upload-log`, { verbose: true });
    }
    let totalCostUSD = publicPricingEstimate; // Issue #1225: token usage + actual model IDs
    let actualModelIds = null;
    // Issue #2037 (review): per-model output-token map, used to report the share of output tokens produced by the fallback model in the "Models used:" section.
    let modelUsageForComment = null;
    if (!isAntigravityTool(tool) && totalCostUSD === null && sessionId && tempDir && !errorMessage) {
      try {
        const { calculateSessionTokens } = await import('../agents/claude/runtime/session-tokens.mjs');
        const tokenUsage = await calculateSessionTokens(sessionId, tempDir, resultModelUsage);
        if (tokenUsage) {
          if (tokenUsage.totalCostUSD !== null && tokenUsage.totalCostUSD !== undefined) {
            totalCostUSD = tokenUsage.totalCostUSD;
            if (verbose) await log(`  💰 Calculated cost: $${totalCostUSD.toFixed(6)}`, { verbose: true });
          }
          if (tokenUsage.modelUsage && Object.keys(tokenUsage.modelUsage).length > 0) {
            actualModelIds = Object.keys(tokenUsage.modelUsage);
            modelUsageForComment = tokenUsage.modelUsage;
            if (verbose) await log(`  🤖 Actual models used: ${actualModelIds.join(', ')}`, { verbose: true });
          }
        }
      } catch (tokenError) {
        if (verbose) await log(`  ⚠️  Could not calculate token cost: ${tokenError.message}`, { verbose: true });
      }
    }
    // Issue #1454: Use resultModelUsage from result JSON when it has more models (includes subagent models)
    if (resultModelUsage && typeof resultModelUsage === 'object') {
      const ids = Object.keys(resultModelUsage);
      if (ids.length > 0 && (!actualModelIds || ids.length > actualModelIds.length)) {
        // Antigravity places the worker first, even when planning costs more.
        if (!isAntigravityTool(tool)) ids.sort((a, b) => (resultModelUsage[b]?.costUSD ?? 0) - (resultModelUsage[a]?.costUSD ?? 0));
        actualModelIds = ids;
        if (!modelUsageForComment) modelUsageForComment = resultModelUsage;
        if (verbose) await log(`  🤖 Using result JSON modelUsage (${ids.length} models): ${ids.join(', ')}`, { verbose: true });
      }
    }
    // Issue #2840: a session that ended before its result (crash, OOM kill, error) still named its model in the stream.
    if (!actualModelIds) {
      const observedModelIds = getObservedModelIds();
      if (observedModelIds.length > 0) {
        actualModelIds = observedModelIds;
        if (verbose) await log(`  🤖 Using models reported in the session stream: ${observedModelIds.join(', ')}`, { verbose: true });
      }
    }
    // For agent tool, extract actual model ID from pricingInfo (Issue #1225)
    if (!actualModelIds && pricingInfo?.modelId) {
      actualModelIds = [pricingInfo.modelId];
    }
    // Issue #1486: Filter out internal/synthetic model entries (e.g., "<synthetic>" from Claude CLI's inference router)
    if (actualModelIds) {
      actualModelIds = actualModelIds.filter(id => !(id.startsWith('<') && id.endsWith('>')));
      if (actualModelIds.length === 0) actualModelIds = null;
    }
    // Issue #1225: Fetch model information for comment using actual models from CLI output
    let modelInfoString = '';
    if (requestedModel || tool || actualModelIds) {
      try {
        let resolvedThinkingInfo = null;
        try {
          resolvedThinkingInfo = effectiveThinking(argv && { ...argv, tool: tool || argv.tool, model: actualModelIds?.[0] ?? argv.model ?? requestedModel }, thinkingInfo);
        } catch (error) {
          if (verbose) await log(`Thinking level unavailable: ${error.message}`, { verbose: true });
        }
        modelInfoString = await getModelInfoForComment({ requestedModel, tool, pricingInfo, actualModelIds, thinkingInfo: resolvedThinkingInfo, fallbackModel: argv?.fallbackModel ?? null, modelUsage: modelUsageForComment, actualModelUnknownReason: errorMessage || isUsageLimit ? 'session ended before result' : 'not reported by the tool' });
        if (verbose && modelInfoString) {
          await log('  🤖 Model info fetched for comment', { verbose: true });
        }
      } catch (modelInfoError) {
        // Non-critical: continue without model info
        if (verbose) {
          await log(`  ⚠️  Could not fetch model info: ${modelInfoError.message}`, { verbose: true });
        }
      }
    }
    const hasTokenStats = Boolean(Object.keys(budgetStatsData?.tokenUsage?.modelUsage ?? {}).length);
    const costInfo = buildCostInfoString(totalCostUSD, anthropicTotalCostUSD, pricingInfo, { includeTokenUsage: !hasTokenStats });
    const budgetStats = budgetStatsData ? buildBudgetStatsString(budgetStatsData.tokenUsage, budgetStatsData.subAgentCalls, { freeModel: isFreeModelPricing(pricingInfo), costReported: totalCostUSD != null }) : '';
    if (isAntigravityTool(tool) && (errorMessage || isUsageLimit)) modelInfoString = costInfo + budgetStats + modelInfoString;
    // Issue #2189: choose the publication route from the file size BEFORE touching
    // the bytes. The old order read the log, sanitized it and escaped it — three
    // full-size strings — and only then discovered the comment was far over
    // GitHub's limit and had to be uploaded instead. On a 134 MB transcript that
    // wasted pre-work alone exhausted V8's ~2 GB old space and killed the run
    // ("FATAL ERROR: Reached heap limit"). A log that cannot possibly fit in a
    // comment is now never read into memory at all: it streams straight to
    // gh-upload-log, which sanitizes it block by block.
    const canBuildInlineComment = !options.memoryAttachment && !useLargeFileMode && logStats.size <= githubLimits.commentMaxSize;
    let logComment = '';
    if (canBuildInlineComment) {
      // Read and sanitize log content
      const rawLogContent = await fs.readFile(logFile, 'utf8');
      if (verbose) {
        await log('  🔍 Sanitizing log content to mask GitHub tokens...', { verbose: true });
      }
      let logContent = await sanitizeForPublication(rawLogContent);
      // Escape code blocks in the log content to prevent them from breaking markdown formatting
      if (verbose) {
        await log('  🔧 Escaping code blocks in log content for safe embedding...', { verbose: true });
      }
      logContent = escapeCodeBlocksInLog(hideCompactionSettings(logContent));
      logComment = buildInlineLogComment({ logContent, logSizeBytes: logStats.size, targetType, customTitle, sessionType, sessionId, errorMessage, errorDuringExecution, isUsageLimit, limitResetTime, toolName, resumeCommand, isAutoResumeEnabled, autoResumeMode, modelInfoString, budgetStats, costInfo, failureAction, sessionEndFooter });
      if (leadingSection) logComment = `${leadingSection}\n\n${logComment}`;
    } else if (verbose) {
      await log(`  ⏭️  Log is ${formatLogSizeForHumans(logStats.size)} — skipping inline comment construction, the log goes straight to gh-upload-log`, { verbose: true });
    }
    // Check GitHub comment size limit or large file mode Issue #1173: Also use gh-upload-log for large files, not just long comments
    if (!canBuildInlineComment || logComment.length > githubLimits.commentMaxSize) {
      if (!canBuildInlineComment) {
        await log(`  📁 Log file too large for inline comment (${formatLogSizeForHumans(logStats.size)}), using gh-upload-log`);
      } else {
        // Issue #2160: this is the expected route for a long log, not a problem — the upload
        // below handles it. Reporting it as a warning made every normal run look degraded.
        await log(`  ℹ️  Log comment too long (${logComment.length} chars, GitHub limit is ${githubLimits.commentMaxSize} chars), using gh-upload-log`);
      }
      await log('  📎 Uploading log using gh-upload-log...');
      try {
        // Check if repository is public or private Issue #1173: Use public upload for public repos, private for private repos
        let isPublicRepo = false;
        try {
          const visibility = await readLogVisibility($, owner, repo);
          if (visibility) {
            isPublicRepo = visibility === 'public';
            if (verbose) {
              await log(`  🔍 Repository visibility: ${visibility}, log upload will be ${isPublicRepo ? 'public' : 'private'}`, { verbose: true });
            }
          }
        } catch (visibilityError) {
          reportError(visibilityError, {
            context: 'check_repo_visibility',
            level: 'warning',
            owner,
            repo,
          });
          // Default to private if we can't determine visibility (safer for private repos)
          isPublicRepo = false;
          await log('  ⚠️  Could not determine repository visibility, defaulting to private for safety');
        }
        // Issue #2189: hand the raw log path to the uploader and let it stream the
        // sanitize into its own private temp file. This used to read the whole log
        // a second time and write a sanitized copy here, after which
        // uploadLogWithGhUploadLog read and sanitized that copy a *third* time —
        // which is why the incident log shows "🔒 Sanitized 591 secrets" twice.
        // There is now exactly one sanitize pass, and it never buffers the file.
        // Use gh-upload-log default auto mode and shared repository fallback.
        const uploadDescription = `Solution draft log for ${targetType === 'pr' ? hostingPullUrl(owner, repo, targetNumber) : hostingIssueUrl(owner, repo, targetNumber)}`;
        failureReport.isPublic = isPublicRepo;
        // Failure paths often pass no tempDir; the active session's clone still lets the log reach the PR branch.
        const branchRepositoryPath = tempDir || getActiveDevelopmentLogRepositoryPath();
        const uploadResult = await uploadLogWithGhUploadLog({
          logFile,
          isPublic: isPublicRepo,
          description: uploadDescription,
          verbose,
          ...(targetType === 'pr' && branchRepositoryPath ? { publishToBranch: sanitizedFile => publishLogToPullRequestBranch({ logFile: sanitizedFile, repositoryPath: branchRepositoryPath, owner, repo, prNumber: targetNumber, sessionId, $, log }), installationToken: currentHost().name === 'github' && isInstallationToken() } : {}),
          ...(uploadRetryDelaysMs ? { retryDelaysMs: uploadRetryDelaysMs, partRetryDelaysMs: uploadRetryDelaysMs } : {}),
        });
        failureReport.attempts = uploadResult.attempts;
        failureReport.sanitizationBlocked = uploadResult.sanitizationBlocked;
        if (uploadResult.uncertain && outcome.key) uncertainLogComments.add(outcome.key);
        if (uploadResult.success) {
          // Use rawUrl for direct file access (single chunk) or url for repository (multiple chunks) Requirements: 1 chunk = direct raw link, >1 chunks = repo link Private repository raw URLs can contain short-lived tokens, so keep private uploads on the stable repository/tree page URL.
          const logUrl = selectLogUploadUrl({ uploadResult, isPublicRepo });
          if (!isUsableLogUrl(logUrl)) {
            await log('  ❌ gh-upload-log completed but no usable log URL was resolved');
            await log('  ⚠️  Full log upload failed; not posting a broken log link');
            for (const line of formatLogLocationConsoleLines(logFile)) await log(line); // Issue #2400
            await reportUploadFailure('gh-upload-log completed but printed no usable log URL');
            return false;
          }
          const uploadTypeLabel = uploadResult.type === 'gist' ? 'Gist' : 'Repository';
          const chunkInfo = uploadResult.chunks > 1 ? ` (${uploadResult.chunks} ${uploadResult.parts?.length > 1 ? 'parts' : 'chunks'})` : '';
          // Issue #2301: a log published as several parts links every part.
          const logLinks = label => formatLogLinkLines({ uploadResult, logUrl, label, selectUrl: part => selectLogUploadUrl({ uploadResult: { ...part, success: true }, isPublicRepo }) });
          if (options.memoryAttachment) return { links: logLinks('View sanitized partial trace') };
          // Create comment with log link
          let logUploadComment;
          // For usage limit cases, always use the dedicated format regardless of errorMessage
          if (isUsageLimit) {
            // Usage limit error format
            logUploadComment = buildUsageLimitSummary({ toolName, limitResetTime, sessionId, resumeCommand, isAutoResumeEnabled, autoResumeMode });
            logUploadComment += `${modelInfoString}

### 📎 **Execution log uploaded as ${uploadTypeLabel}${chunkInfo}** (${Math.round(logStats.size / 1024)}KB)
${logLinks('View complete execution log')}`;
          } else if (errorMessage) {
            // Failure log format (non-usage-limit errors)
            logUploadComment = `## 🚨 ${SOLUTION_DRAFT_FAILED_MARKER}
The automated solution draft encountered an error:
\`\`\`
${errorMessage}
\`\`\`${failureAction}${modelInfoString}

### 📎 **Failure log uploaded as ${uploadTypeLabel}${chunkInfo}** (${Math.round(logStats.size / 1024)}KB)
${logLinks('View complete failure log')}

---
*${NOW_WORKING_SESSION_IS_ENDED_MARKER}, feel free to review and add any feedback on the solution draft.*`;
          } else if (errorDuringExecution) {
            // Issue #1088: "Finished with errors" format - work may have been completed but errors occurred
            logUploadComment = `## ⚠️ ${SOLUTION_DRAFT_FINISHED_WITH_ERRORS_MARKER}
This log file contains the complete execution trace of the AI ${targetType === 'pr' ? 'solution draft' : 'analysis'} process.${costInfo}${budgetStats}${modelInfoString}

> **Note**: The session encountered errors during execution, but some work may have been completed. Please review the changes carefully.

### 📎 **Log file uploaded as ${uploadTypeLabel}${chunkInfo}** (${Math.round(logStats.size / 1024)}KB)
${logLinks('View complete solution draft log')}

---
${sessionEndFooter}`;
          } else {
            // Success log format - use helper function for cost info
            // Determine title based on session type See: https://github.com/link-assistant/hive-mind/issues/1152 Issue #1625: titles embed SOLUTION_DRAFT_LOG_MARKER (single source).
            let title = customTitle;
            let sessionNote = '';
            if (sessionType === 'auto-resume') {
              title = `🔄 ${SOLUTION_DRAFT_LOG_MARKER} (auto resume on limit reset)`;
              sessionNote = '\n**Note**: This session was automatically resumed after a usage limit reset, with the previous context preserved.\n';
            } else if (sessionType === 'auto-restart') {
              title = `🔄 ${SOLUTION_DRAFT_LOG_MARKER} (auto restart on limit reset)`;
              sessionNote = '\n**Note**: This session was automatically restarted after a usage limit reset (fresh start).\n';
            } else if (sessionType === 'resume') {
              title = `🔄 ${SOLUTION_DRAFT_LOG_MARKER} (Resumed)`;
              sessionNote = '\n**Note**: This session was manually resumed using the --resume flag.\n';
            }
            logUploadComment = `## ${title}
This log file contains the complete execution trace of the AI ${targetType === 'pr' ? 'solution draft' : 'analysis'} process.${costInfo}${budgetStats}${modelInfoString}
${sessionNote}
### 📎 **Log file uploaded as ${uploadTypeLabel}${chunkInfo}** (${Math.round(logStats.size / 1024)}KB)
${logLinks('View complete solution draft log')}

---
${sessionEndFooter}`;
          }
          if (leadingSection) logUploadComment = `${leadingSection}\n\n${logUploadComment}`;
          const posted = await postTrackedComment({ $, owner, repo, targetNumber, targetType, body: logUploadComment, verifyReceipt: true });
          if (posted.ok) {
            await notePublishedLog(options, posted);
            const status = getLogUploadTerminalStatus({ errorMessage, errorDuringExecution, isUsageLimit });
            await log(`  ${status.emoji} ${status.label} uploaded to ${targetName} as ${isPublicRepo ? 'public' : 'private'} ${uploadTypeLabel}${chunkInfo}${posted.commentId ? ` (comment id=${posted.commentId})` : ''}`);
            await log(`  🔗 Log URL: ${logUrl}`);
            await log(`  📊 Log size: ${Math.round(logStats.size / 1024)}KB`);
            // Issue #1952: Record that a session log was attached anywhere in this process so the top-level --attach-logs safety net can guarantee no session finishes with no logs.
            global.logAttachedToGitHub = true;
            return true;
          } else {
            if (outcome.key) uncertainLogComments.add(outcome.key);
            await log(`  ❌ Failed to post comment with log link: ${posted.stderr?.toString() || 'unknown error'}`);
            return false;
          }
        } else {
          await log('  ❌ gh-upload-log failed');
          await log('  ⚠️  Full log upload failed; not posting a truncated log because --attach-logs must preserve complete logs');
          for (const line of formatLogLocationConsoleLines(logFile)) await log(line); // Issue #2400
          await reportUploadFailure(uploadResult.failureReason);
          return false;
        }
      } catch (uploadError) {
        reportError(uploadError, {
          context: 'upload_log_gh_upload_log',
          level: 'error',
        });
        await log(`  ❌ Error uploading log: ${describeCredentialSanitizationFailure(uploadError)}`);
        await log('  ⚠️  Full log upload failed; not posting a truncated log because --attach-logs must preserve complete logs');
        for (const line of formatLogLocationConsoleLines(logFile)) await log(line); // Issue #2400
        await reportUploadFailure(describeCredentialSanitizationFailure(uploadError));
        return false;
      }
    } else {
      // Comment fits within limit
      const regularOk = await attachRegularComment(options, logComment, outcome);
      // Issue #1952: see note above — mark a successful attach for the --attach-logs safety net.
      if (regularOk) {
        global.logAttachedToGitHub = true;
      }
      return regularOk;
    }
  } catch (uploadError) {
    // Issue #1212: ENOSPC-specific actionable guidance
    const msg = isENOSPC(uploadError) ? 'ENOSPC: No space left on device during log upload. Free disk space and retry.' : `Error uploading log file: ${describeCredentialSanitizationFailure(uploadError)}`;
    await log(`  ❌ ${msg}`);
    if (failureReport.logSizeBytes > 0) await reportUploadFailure(msg);
    return false;
  } finally {
    // Issue #2189: the closing sample must run on every exit path, including the
    // failure ones — an upload that died half way through is exactly the case
    // whose memory profile we need.
    if (uploadPhaseEntered) await sampleUpload(RESOURCE_PHASE_LOG_UPLOAD_END, 'log upload end');
  }
}
/**
 * Helper to attach a regular comment when it fits within limits
 */
async function attachRegularComment(options, logComment, outcome) {
  const fs = (await use('fs')).promises;
  const { targetType, targetNumber, owner, repo, $, log, logFile, errorMessage, errorDuringExecution, isUsageLimit } = options;
  const targetName = targetType === 'pr' ? 'Pull Request' : 'Issue';
  const logStats = await fs.stat(logFile);
  const posted = await postTrackedComment({ $, owner, repo, targetNumber, targetType, body: logComment, verifyReceipt: true });
  if (posted.ok) {
    await notePublishedLog(options, posted);
    const status = getLogUploadTerminalStatus({ errorMessage, errorDuringExecution, isUsageLimit });
    await log(`  ${status.emoji} ${status.label} uploaded to ${targetName} as comment${posted.commentId ? ` (id=${posted.commentId})` : ''}`);
    await log(`  📊 Log size: ${Math.round(logStats.size / 1024)}KB`);
    return true;
  } else {
    if (outcome.key) uncertainLogComments.add(outcome.key);
    await log(`  ❌ Failed to upload log to ${targetName}: ${posted.stderr?.toString() || 'unknown error'}`);
    return false;
  }
}
/**
 * Detects if an error is due to GitHub API rate limiting
 * @param {Error|string} error - The error to check
 * @returns {boolean} True if the error indicates rate limiting
 */
export function isRateLimitError(error) {
  const errorMessage = (error.message || error.toString()).toLowerCase();
  // Common rate limit error patterns
  const rateLimitPatterns = ['rate limit', 'secondary rate limit', 'exceeded.*limit', 'too many requests', 'abuse detection', 'wait a few minutes', 'http 403.*rate', 'api rate limit exceeded'];
  return rateLimitPatterns.some(pattern => {
    return new RegExp(pattern).test(errorMessage);
  });
}
/**
 * Helper function to fetch all issues with pagination and rate limiting
 * Note: GitHub Search API has a hard limit of 1000 results total.
 * For user/org queries with >1000 issues, the fetchIssuesFromRepositories fallback should be used.
 * @param {string} baseCommand - The base gh command to execute
 * @returns {Promise<Array>} Array of issues
 */
export async function fetchAllIssuesWithPagination(baseCommand) {
  // Import log and cleanErrorMessage from lib.mjs
  const { log, cleanErrorMessage } = await import('../../lib.mjs');
  try {
    // First, try without pagination to see if we get more than the default limit
    await log('   📊 Fetching issues with improved limits and rate limiting...', { verbose: true });
    // Add a 5-second delay before making the API call to respect rate limits
    await log('   ⏰ Waiting 5 seconds before API call to respect rate limits...', { verbose: true });
    await interruptibleDelay(timeouts.githubApiDelay);
    const startTime = Date.now();
    // Use appropriate page sizes: 100 for search API (more restrictive), 1000 for regular listing
    const commandWithoutLimit = baseCommand.replace(/--limit\s+\d+/, '');
    const isSearchCommand = commandWithoutLimit.includes('gh search');
    const maxPageSize = isSearchCommand ? 100 : 1000;
    const improvedCommand = `${commandWithoutLimit} --limit ${maxPageSize}`;
    await log(`   🔎 Executing: ${improvedCommand}`, { verbose: true });
    // #1756: use execGhWithRetry so transient 5xx (e.g., 504) auto-retry
    const { stdout } = await execGhWithRetry(improvedCommand, {
      execOptions: { encoding: 'utf8', env: process.env },
      label: 'gh search/list issues (paginated)',
    });
    const endTime = Date.now();
    const issues = JSON.parse(stdout || '[]');
    await log(`   ✅ Fetched ${issues.length} issues in ${Math.round((endTime - startTime) / 1000)}s`);
    // If we got exactly the max page size, there might be more - log a warning and throw error to trigger fallback
    if (issues.length === maxPageSize) {
      await log(`   ⚠️  Hit the ${maxPageSize} issue limit - there may be more issues available`, { level: 'warning' });
      if (isSearchCommand) {
        await log('   💡 GitHub Search API is limited to 1000 results max. Triggering repository fallback for complete results.', { level: 'info' });
        // Throw an error to trigger the fallback to fetchIssuesFromRepositories which uses GraphQL pagination
        throw new Error(`Hit search API limit of ${maxPageSize} issues - need repository-by-repository fallback for complete results`);
      } else if (maxPageSize >= 1000) {
        await log(`   💡 Consider filtering by labels or date ranges for repositories with >${maxPageSize} open issues`, { level: 'info' });
      }
    }
    // Add a 5-second delay after the call to be extra safe with rate limits
    await log('   ⏰ Adding 5-second delay after API call to respect rate limits...', { verbose: true });
    await interruptibleDelay(timeouts.githubApiDelay);
    return issues;
  } catch (error) {
    await log(`   ❌ Enhanced fetch failed: ${cleanErrorMessage(error)}`, { level: 'error' });
    // Check if this is a rate limit error - if so, re-throw immediately
    if (isRateLimitError(error)) {
      await log('   ⚠️  Rate limit detected - re-throwing for caller to handle', { verbose: true });
      throw error;
    }
    // Check if this is the "hit search API limit" error - if so, re-throw to trigger repository fallback
    const errorMsg = error.message || error.toString();
    if (errorMsg.includes('Hit search API limit') || errorMsg.includes('repository-by-repository fallback')) {
      await log('   🔄 Re-throwing error to trigger repository-by-repository fallback...', { verbose: true });
      throw error;
    }
    // For other errors, try a simple fallback with default limit
    try {
      await log('   🔄 Falling back to default behavior...', { verbose: true });
      const fallbackCommand = baseCommand.includes('--limit') ? baseCommand : `${baseCommand} --limit 100`;
      await interruptibleDelay(timeouts.githubRepoDelay); // Shorter delay for fallback
      // #1756: use execGhWithRetry on fallback too
      const { stdout } = await execGhWithRetry(fallbackCommand, {
        execOptions: { encoding: 'utf8', env: process.env },
        label: 'gh search/list issues (fallback)',
      });
      const issues = JSON.parse(stdout || '[]');
      await log(`   ⚠️  Fallback: fetched ${issues.length} issues (limited to 100)`, { level: 'warning' });
      return issues;
    } catch (fallbackError) {
      await log(`   ❌ Fallback also failed: ${cleanErrorMessage(fallbackError)}`, { level: 'error' });
      // Re-throw the error so the caller can handle it appropriately
      throw fallbackError;
    }
  }
}
// Function to fetch issues from GitHub Projects v2
export async function fetchProjectIssues(projectNumber, owner, statusFilter) {
  try {
    await log(`🔍 Fetching issues from GitHub Project #${projectNumber} (owner: ${owner}, status: ${statusFilter})`);
    // Check for project scope in GitHub CLI authentication
    try {
      // Issue #2130: --show-token prints the token in clear text; mirroring it would put a live credential on stdout and in the log file.
      const authStatus = await $(QUIET_PROBE)`gh auth status --show-token`;
      if (!authStatus.stdout.includes('project') && (process.env.GH_TOKEN || process.env.GITHUB_TOKEN)) {
        // A token-only installation has no CLI scopes to inspect. Let the
        // project query itself verify access instead of assuming denial.
        return await getProvider().projectIssues({ projectOwner: owner, number: projectNumber, status: statusFilter });
      }
      if (!authStatus.stdout.includes('project')) {
        throw new Error('Missing project scope. Run: gh auth refresh -s project');
      }
    } catch (error) {
      reportError(error, {
        context: 'lib/github/index.mjs - GitHub CLI auth status check',
        level: 'error',
      });
      throw new Error('GitHub CLI authentication failed. Please run: gh auth login', { cause: error });
    }
    // Add delay to respect rate limits
    await log('   ⏰ Waiting 2 seconds before API call to respect rate limits...', { verbose: true });
    await interruptibleDelay(timeouts.githubRepoDelay);
    const startTime = Date.now();
    // Fetch all project items
    await log(`   🔎 Executing: gh project item-list ${projectNumber} --owner ${owner} --format json --limit 100`, {
      verbose: true,
    });
    const result = await $`gh project item-list ${projectNumber} --owner ${owner} --format json --limit 100`;
    const endTime = Date.now();
    const projectData = JSON.parse(result.stdout?.toString() || '{"items": []}');
    const allItems = projectData.items || [];
    await log(`   📊 Found ${allItems.length} total project items in ${Math.round((endTime - startTime) / 1000)}s`);
    // Filter by status and item type (only Issues)
    const filteredIssues = allItems.filter(item => {
      // Check if it's an Issue (not PR, Discussion, etc.)
      if (item.content?.type !== 'Issue') {
        return false;
      }
      // Check status field - look for Status field in fieldValueByName
      const statusField = item.fieldValueByName?.Status;
      if (!statusField) {
        // If no status field, skip this item
        return false;
      }
      // Match against configured status value
      return statusField.name === statusFilter;
    });
    // Extract issue information
    const issues = filteredIssues.map(item => ({
      url: item.content.url,
      title: item.content.title,
      number: item.content.number,
      repository: item.content.repository,
      labels: item.content.labels || [],
      state: item.content.state || 'open',
    }));
    await log(`   ✅ Found ${issues.length} issues with status "${statusFilter}"`);
    if (issues.length > 0) {
      await log('   📋 Issues found:', { verbose: true });
      for (const issue of issues) {
        await log(`      • #${issue.number}: ${issue.title}`, { verbose: true });
      }
    }
    // Add delay after API call
    await log('   ⏰ Adding 2-second delay after API call to respect rate limits...', { verbose: true });
    await interruptibleDelay(timeouts.githubRepoDelay);
    return issues;
  } catch (error) {
    await log(`   ❌ Failed to fetch project issues: ${cleanErrorMessage(error)}`, { level: 'error' });
    // Provide helpful error messages for common issues
    if (error.message.includes('project scope')) {
      await log('   💡 To fix this, run: gh auth refresh -s project', { level: 'info' });
    } else if (error.message.includes('authentication')) {
      await log('   💡 To fix this, run: gh auth login', { level: 'info' });
    } else if (error.message.includes('not found') || error.message.includes('404')) {
      await log('   💡 Check that the project number and owner are correct', { level: 'info' });
      await log('   💡 Make sure you have access to the project', { level: 'info' });
    }
    return [];
  }
}
// Re-export batch operations from separate module
export const batchCheckPullRequestsForIssues = batchCheckPRs;
// A failed or partial read can still contain a syntactically valid object.
function viewResult(result, number, fields) {
  const stdout = result.stdout?.toString() ?? '';
  const stderr = result.stderr?.toString() ?? '';
  let data = null;
  if (completeGitOutput(result) && !stderr.includes('Could not resolve')) {
    try {
      const record = JSON.parse(stdout);
      const checkNumber = fields.split(',').includes('number') || record?.number !== undefined;
      if (record && typeof record === 'object' && !Array.isArray(record) && Object.keys(record).length && record.error == null && (record.errors == null || (Array.isArray(record.errors) && !record.errors.length)) && (!checkNumber || record.number === Number(number))) data = record;
    } catch {
      // Leave data unavailable and return an explicit failure to the caller.
    }
  }
  return { code: data ? 0 : result.code || 1, stdout, stderr, output: stdout + stderr, data, captureStatus: result.captureStatus, signal: result.signal };
}
/**
 * Universal function to view a pull request using gh pr view
 * @param {Object} options - Configuration options
 * @param {number|string} options.prNumber - PR number to view
 * @param {string} options.owner - Repository owner
 * @param {string} options.repo - Repository name
 * @param {string} [options.jsonFields='headRefName,body,number,mergeStateStatus,state,headRepositoryOwner'] - JSON fields to return
 * @returns {Promise<{code: number, stdout: string, stderr: string, data: Object|null}>}
 */
export async function ghPrView({ prNumber, owner, repo, run = $, signal = AbortSignal.timeout(BOT_GH_QUERY_TIMEOUT_MS), jsonFields = 'headRefName,body,number,mergeStateStatus,state,headRepositoryOwner' }) {
  try {
    const prResult = await probeCommand(run, { ...QUIET_PROBE, signal })`gh pr view ${prNumber} --repo ${owner}/${repo} --json ${jsonFields}`;
    return viewResult(prResult, prNumber, jsonFields);
  } catch (error) {
    return {
      code: error.code || 1,
      stdout: error.stdout?.toString() || '',
      stderr: error.stderr?.toString() || error.message || '',
      data: null,
      output: (error.stdout?.toString() || '') + (error.stderr?.toString() || error.message || ''),
    };
  }
}
/**
 * Universal function to view an issue using gh issue view
 * @param {Object} options - Configuration options
 * @param {number|string} options.issueNumber - Issue number to view
 * @param {string} options.owner - Repository owner
 * @param {string} options.repo - Repository name
 * @param {string} [options.jsonFields='number,title'] - JSON fields to return
 * @returns {Promise<{code: number, stdout: string, stderr: string, data: Object|null}>}
 */
export async function ghIssueView({ issueNumber, owner, repo, run = $, jsonFields = 'number,title' }) {
  try {
    const issueResult = await probeCommand(run, { ...QUIET_PROBE, signal: AbortSignal.timeout(BOT_GH_QUERY_TIMEOUT_MS) })`gh issue view ${issueNumber} --repo ${owner}/${repo} --json ${jsonFields}`;
    return viewResult(issueResult, issueNumber, jsonFields);
  } catch (error) {
    return {
      code: error.code || 1,
      stdout: error.stdout?.toString() || '',
      stderr: error.stderr?.toString() || error.message || '',
      data: null,
      output: (error.stdout?.toString() || '') + (error.stderr?.toString() || error.message || ''),
    };
  }
}
/**
 * Handle PR not found error and check if an issue exists with the same number
 * Provides user-friendly error messages and command suggestions
 * @param {Object} options - Configuration options
 * @param {number} options.prNumber - PR number that doesn't exist
 * @param {string} options.owner - Repository owner
 * @param {string} options.repo - Repository name
 * @param {Object} options.argv - Command line arguments object (for reconstructing command)
 * @param {boolean} [options.shouldAttachLogs] - Whether --attach-logs was used
 * @returns {Promise<void>}
 */
export async function handlePRNotFoundError({ prNumber, owner, repo, argv, shouldAttachLogs }) {
  await log(`Error: PR #${prNumber} does not exist in ${owner}/${repo}`, { level: 'error' });
  await log('', { level: 'error' });
  try {
    const issueCheckResult = await ghIssueView({ issueNumber: prNumber, owner, repo, jsonFields: 'number,title' });
    if (issueCheckResult.code === 0 && issueCheckResult.data) {
      await log(`💡 However, Issue #${prNumber} exists with the same number:`, { level: 'error' });
      await log(`   Title: "${issueCheckResult.data.title}"`, { level: 'error' });
      await log('', { level: 'error' });
      await log('🔧 Did you mean to work on the issue instead?', { level: 'error' });
      await log('   Try this corrected command:', { level: 'error' });
      await log('', { level: 'error' });
      const commandParts = [`solve ${hostingIssueUrl(owner, repo, prNumber)}`];
      // Issue #3190: suggest the SAME options the user ran with, not a hand-picked subset
      const { getPreservedSolveCliArgs, SOLVE_RELAUNCH_STATE_OPTIONS } = await import('../cli/solve/forwarded-args.mjs');
      commandParts.push(...getPreservedSolveCliArgs({ exclude: [...SOLVE_RELAUNCH_STATE_OPTIONS, 'attach-logs'] }));
      if (shouldAttachLogs || argv.attachLogs || argv['attach-logs']) commandParts.push('--attach-logs');
      await log(`   ${commandParts.join(' ')}`, { level: 'error' });
      await log('', { level: 'error' });
    }
  } catch {
    // Silently ignore if issue check fails
  }
}
/**
 * Detect if a repository is public or private
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @returns {Promise<{isPublic: boolean, visibility: string|null}>} Repository visibility info
 */
export async function detectRepositoryVisibility(owner, repo) {
  try {
    // Issue #1536: retry on transient network errors
    const visibilityResult = await ghCmdRetry(() => probeCommand($, { ...QUIET_PROBE, signal: AbortSignal.timeout(BOT_GH_QUERY_TIMEOUT_MS) })`gh api repos/${owner}/${repo} --jq .visibility`, { retryTruncatedReply: true, label: `visibility ${owner}/${repo}` });
    if (completeGitOutput(visibilityResult) && ['public', 'private', 'internal'].includes(visibilityResult.stdout.toString().trim())) {
      const visibility = visibilityResult.stdout.toString().trim();
      const isPublic = visibility === 'public';
      if (global.verboseMode) {
        await log(`   Repository visibility: ${visibility}`, { verbose: true });
      }
      return { isPublic, visibility };
    }
    // If API call failed, default to assuming public (safer to keep temp directories)
    if (global.verboseMode) {
      await log('   Warning: Could not detect repository visibility, defaulting to public', { verbose: true });
    }
    return { isPublic: true, visibility: null };
  } catch (error) {
    reportError(error, {
      context: 'detect_repository_visibility',
      owner,
      repo,
      operation: 'get_repo_visibility',
    });
    // Default to public (safer to keep temp directories on error)
    if (global.verboseMode) {
      await log(`   Warning: Error detecting visibility: ${cleanErrorMessage(error)}`, { verbose: true });
    }
    return { isPublic: true, visibility: null };
  }
}
export { validateGitHubEntityExistence } from './entity-validation.mjs'; // Issue #1552
export const batchCheckArchivedRepositories = batchCheckArchived; // Re-export batch archived check
export { uploadLogWithGhUploadLog } from './logs/log-upload.mjs'; // Re-export log upload function
// Export all functions as default object too
export default {
  maskGitHubToken,
  getGitHubTokensFromFiles,
  getGitHubTokensFromCommand,
  escapeCodeBlocksInLog,
  isSafeToken,
  isHexInSafeContext,
  sanitizeLogContent,
  checkFileInBranch,
  checkGitHubPermissions,
  checkRepositoryWritePermission,
  attachLogToGitHub,
  getToolDisplayName,
  uploadLogWithGhUploadLog,
  fetchAllIssuesWithPagination,
  fetchProjectIssues,
  isRateLimitError,
  batchCheckPullRequestsForIssues,
  buildGitHubPullRequestUrl,
  buildGitHubPullRequestUrlOrNull,
  parseGitHubUrl,
  normalizeGitHubUrl,
  isGitHubUrlType,
  ghPrView,
  ghIssueView,
  handlePRNotFoundError,
  detectRepositoryVisibility,
  batchCheckArchivedRepositories,
};
