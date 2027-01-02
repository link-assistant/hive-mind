#!/usr/bin/env node
// Import Sentry instrumentation first (must be before other imports)
import '../instrument.mjs';
import '../lib/docker/isolation/task-exec.mjs';
import { commandOutput } from '../lib/runtime/errors/transient-errors.mjs';
import { ensureUseM } from '../lib/runtime/modules/use-m-bootstrap.mjs';
const earlyArgs = process.argv.slice(2);
const { handleSolveEarlyExit, resolveStartupLogDirectory } = await import('../lib/cli/solve/bootstrap.mjs');
await handleSolveEarlyExit(earlyArgs);
const { promptText } = await import('../lib/prompts/prompt-text.mjs');
const use = (globalThis.use = await ensureUseM());
const { $: __rawDollar$ } = await use('command-stream');
const { configureGitHubRateLimitLogging, wrapDollarWithGhRetry } = await import('../lib/github/rate-limit.mjs');
const $ = wrapDollarWithGhRetry(__rawDollar$);
const config = await import('../lib/cli/solve/config.mjs');
const { initializeConfig, parseArguments } = config;
const sentryLib = await import('../lib/telemetry/sentry.mjs');
const { initializeSentry, addBreadcrumb, reportError, closeSentry } = sentryLib;
const { yargs, hideBin } = await initializeConfig(use);
const path = (await use('path')).default;
const fs = (await use('fs')).promises;
const crypto = (await use('crypto')).default;
const memoryCheck = await import('../memory-check.mjs');
const lib = await import('../lib.mjs');
const { log, setLogFile, getLogFile, getAbsoluteLogPath, cleanErrorMessage, formatAligned, formatToolExecutionFailure, extractToolErrorCore, getVersionInfo, logSolveStartup, setupVerboseLogInterceptor, setupStdioLogInterceptor } = lib;
// Issue #2161: terminal subscription/account-access blocks.
const { detectSubscriptionError, formatSubscriptionErrorReport, formatSubscriptionErrorSummary, formatSubscriptionFailureActions, SUBSCRIPTION_BLOCKED_MARKER } = await import('../lib/limits/subscription-error.mjs');
const githubLib = await import('../lib/github/index.mjs');
const { sanitizeLogContent, attachLogToGitHub, getToolDisplayName } = githubLib;
const validation = await import('../lib/cli/solve/validation.mjs');
const { validateGitHubUrl, showAttachLogsWarning, initializeLogFile, validateUrlRequirement, validateContinueOnlyOnFeedback, performSystemChecks } = validation;
const autoContinue = await import('../lib/github/solve/auto-continue.mjs');
const { processAutoContinueForIssue } = autoContinue;
const repository = await import('../lib/github/repositories/repository.mjs');
const { setupTempDirectory, cleanupTempDirectory } = repository;
const results = await import('../lib/github/solve/results.mjs');
const { cleanupClaudeFile, showSessionSummary, verifyResults, buildClaudeResumeCommand, buildSolveResumeCommand, maybeAttachWorkingSessionSummary, verifyPullRequestIssueLinkAfterAutoRestart } = results;
const claudeLib = await import('../lib/agents/tools/claude.mjs');
const { executeClaude } = claudeLib;
const usageLimitLib = await import('../lib/limits/usage-limit.mjs');
const { formatResetTimeWithRelative } = usageLimitLib;
const errorHandlers = await import('../lib/github/solve/error-handlers.mjs');
const { createUncaughtExceptionHandler, createUnhandledRejectionHandler, exitOnRouterAuthViolation, handleMainExecutionError, handleNoPrAvailableError } = errorHandlers;
const { notifyIssueAboutPrePullRequestFailure } = await import('../lib/cli/solve/pre-pr-failure-notifier.mjs');
const watchLib = await import('../lib/github/solve/watch.mjs');
const { startWatchMode } = watchLib;
const { startAutoRestartUntilMergeable } = await import('../lib/github/merge/auto-merge.mjs');
const { runAutoEnsureRequirements } = await import('../lib/github/solve/auto-ensure.mjs');
const { runKeepWorkingUntilDone } = await import('../lib/github/solve/keep-working.mjs');
const { runEscalation } = await import('../lib/github/solve/escalate.mjs');
const { runEnsureAllSubIssuesAddressed } = await import('../lib/github/solve/ensure-sub-issues.mjs');
const { finalizeSolveProcess } = await import('../lib/cli/solve/finalize.mjs');
const exitHandler = await import('../lib/runtime/exit-handler.mjs');
const { initializeExitHandler, installGlobalExitHandlers, safeExit: baseSafeExit, logActiveHandles } = exitHandler;
const { RESOURCE_PHASE_AFTER_AGENT, RESOURCE_PHASE_AFTER_CLONE, RESOURCE_PHASE_SOLVE_EXIT, RESOURCE_PHASE_SOLVE_START, recordResourceSnapshot } = await import('../lib/cli/solve/resource-diagnostics.mjs');
const { createInterruptWrapper } = await import('../lib/cli/solve/interrupt.mjs');
// Issue #1823: working-session guard for --do-not-shutdown-in-the-middle-of-working-session.
const { configureWorkingSession, beginWorkingSession, endWorkingSession } = await import('../lib/sessions/working-session.mjs');
const getResourceSnapshot = memoryCheck.getResourceSnapshot;
const { handleAutoPrCreation } = await import('../lib/github/pulls/auto-pr.mjs');
const { ensurePullRequestBaseBranch } = await import('../lib/github/pulls/pr-base-guard.mjs');
const { setupRepositoryAndClone, verifyDefaultBranchAndStatus } = await import('../lib/github/repositories/repo-setup.mjs');
const { recordAfterCloneSize, recordAfterAgentSize } = await import('../lib/cli/solve/disk-diagnostics.mjs');
const { createOrCheckoutBranch } = await import('../lib/github/repositories/branch.mjs');
const { startWorkSession, endWorkSession, SESSION_TYPES } = await import('../lib/cli/solve/session.mjs');
const { attachFinalLogIfMissing, attachLogAfterPostSolveRestarts, attachLogAfterAutoMergeBlocked } = await import('../lib/logging/attach-logs-guarantee.mjs'); // Issue #1952, #2306, #2395
const { collectAndCommitDevelopmentLogArtifacts, fetchIssueType, isDevelopmentLogEnabled, isIssueTypeAwarePromptEnabled } = await import('../lib/github/logs/development-log.mjs');
const { createDevelopmentLogFinalizer } = await import('../lib/github/logs/development-log.finalize.mjs');
// Issue #1625: centralized markers + tracked comment posting for solve.mjs's own usage-limit notifications (so they're excluded from the "did the AI post anything?" check in --auto-attach-solution-summary).
const { postTrackedComment, USAGE_LIMIT_REACHED_MARKER } = await import('../lib/github/comments/tool-comments.mjs');
const { prepareFeedbackAndTimestamps, checkUncommittedChanges, checkForkActions } = await import('../lib/github/solve/preparation.mjs');
const { autoAcceptInviteForRepo } = await import('../lib/github/repositories/accept-invite.mjs');
const { withForkSecurityNote, recheckForkSession } = await import('../lib/github/repositories/fork-access.mjs');
const { handleAutoForkOption } = await import('../lib/github/repositories/fork-detection.mjs');
const { resolveUncommittedChangesTool } = await import('../lib/cli/solve/tool-uncommitted.mjs');
const { classifySessionResult } = await import('../lib/sessions/result.mjs'); // Issue #2316
const { withLatestLogUsage } = await import('../lib/logging/attach-state.mjs');
const { isAntigravityTool } = await import('../lib/agents/antigravity/runtime.mjs');
const { isPrepareOnly } = await import('../lib/formal-ai/index.mjs');
await initializeLogFile(null);
await (await import('../lib/cli/solve/log-dir.mjs')).moveLogFileToLogDir(resolveStartupLogDirectory(earlyArgs), { getLogFile, setLogFile, log });
const versionInfo = await getVersionInfo();
const rawCommand = await logSolveStartup(versionInfo);
let finalResourceSnapshotRecorded = false;
const safeExit = async (code = 0, reason = 'Process completed', options = {}) => {
  if (!finalResourceSnapshotRecorded) {
    finalResourceSnapshotRecorded = true;
    await recordResourceSnapshot({ phase: RESOURCE_PHASE_SOLVE_EXIT, log, diskPath: '/', label: `solve exit ${code}` });
  }
  return await baseSafeExit(code, reason, options);
};
let argv;
try {
  argv = await parseArguments(yargs, hideBin);
} catch (error) {
  // Handle argument parsing errors with helpful messages
  await log(`❌ ${error.message}`, { level: 'error' });
  await log('', { level: 'error' });
  await log('Use /help to see available options', { level: 'error' });
  await safeExit(1, 'Invalid command-line arguments');
}
const prepareOnly = isPrepareOnly(argv);
if (argv.autoCommitToRecoveryBranch) process.env.HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH = 'true'; // Issue #4252: opt-in; failure auto-commits go to the PR branch by default
global.verboseMode = argv.verbose;
argv._solveResumeExtraArgs = (await import('../lib/cli/solve/forwarded-args.mjs')).getManualResumeSolveCliArgs(); // Issue #3190: printed resume commands keep every original option
await (await import('../lib/cli/solve/log-dir.mjs')).moveLogFileToLogDir(argv.logDir, { getLogFile, setLogFile, log }); // Issue #2625: --log-dir was parsed but never applied
setupVerboseLogInterceptor(); // Issue #1466: capture [VERBOSE] output in log files
setupStdioLogInterceptor(); // Issue #1549: capture ALL terminal output in log file
configureGitHubRateLimitLogging({
  enabled: argv.githubRateLimitsLogging === true,
  log,
});
await recordResourceSnapshot({ phase: RESOURCE_PHASE_SOLVE_START, log, diskPath: '/', label: 'solve start', logExecutionContext: true }); // #2001: detect+report container context
let { checkForUncommittedChanges, agentCommanderLib } = await resolveUncommittedChangesTool({ argv, claudeLib });
const shouldAttachLogs = !prepareOnly && (argv.attachLogs || argv['attach-logs']);
await showAttachLogsWarning(shouldAttachLogs);
const absoluteLogPath = path.resolve(getLogFile());
// Initialize Sentry integration (unless disabled)
if (argv.sentry) {
  await initializeSentry({
    noSentry: !argv.sentry,
    debug: argv.verbose,
    version: process.env.npm_package_version || '0.12.0',
  });
  // Add breadcrumb for solve operation
  addBreadcrumb({
    category: 'solve',
    message: 'Started solving issue',
    level: 'info',
    data: {
      model: argv.model,
      issueUrl: argv['issue-url'] || argv._?.[0] || 'not-set-yet',
    },
  });
}
// Create cleanup/interrupt wrappers populated with context as solve progresses
let cleanupContext = { tempDir: null, argv: null, limitReached: false, branchName: null, prNumber: null, owner: null, repo: null };
const cleanupWrapper = async () => {
  if (cleanupContext.tempDir && cleanupContext.argv) {
    await cleanupTempDirectory(cleanupContext.tempDir, cleanupContext.argv, cleanupContext.limitReached);
  }
};
const interruptWrapper = prepareOnly ? null : createInterruptWrapper({ cleanupContext, checkForUncommittedChanges, shouldAttachLogs, attachLogToGitHub, getLogFile, sanitizeLogContent, $, log });
initializeExitHandler(getAbsoluteLogPath, log, cleanupWrapper, interruptWrapper, ({ code, reason, failureActionSection }) => notifyIssueAboutPrePullRequestFailure({ code, reason, failureActionSection, argv, globalState: global, $, log, getLogFile, shouldAttachLogs, attachLogToGitHub, sanitizeLogContent, rawCommand }));
if (!prepareOnly) exitHandler.setRunEndHook(async ({ reason }) => (await import('../lib/github/pulls/pr-draft-state.mjs')).restoreDeliberateDraftsAtRunEnd({ $, log, formatAligned, reason: `run end (${reason})`, reportError })); // #2312: never leave a PR in draft at run end
installGlobalExitHandlers({ handleProcessErrors: false }); // #2117: solve's richer process-error handlers below must not race a duplicate pair.
// Issue #1823: Configure the working-session guard. When the experimental --do-not-shutdown-in-the-middle-of-working-session flag is set (hive passes it to every worker), an interrupt received during an AI working session is deferred: solve lets the AI finish, auto-commits, then shuts down gracefully instead of aborting the AI tool mid-run.
configureWorkingSession({ enabled: argv['do-not-shutdown-in-the-middle-of-working-session'] === true, log });
const markFailureNotificationPosted = targetType => {
  global.preExitFailureNotificationPosted = true;
  if (targetType === 'pr') {
    global.pullRequestFailureNotificationPosted = true;
  } else if (targetType === 'issue') {
    global.prePullRequestFailureNotificationPosted = true;
  }
};
let issueUrl = argv['issue-url'] || argv._[0];
const { selectCliTarget } = await import('../lib/git-hosting/context.mjs');
const hosting = selectCliTarget(issueUrl);
await log(`Git hosting provider: ${hosting.displayName} (${hosting.cliTool || 'REST'})`, { verbose: true });
if (!issueUrl) {
  await log('Usage: solve.mjs <issue-url> [options]', { level: 'error' });
  await log('Error: Missing required github issue or pull request URL', { level: 'error' });
  await log('Run "solve.mjs --help" for more information', { level: 'error' });
  await safeExit(1, 'Missing required repository, issue or review URL');
}
// Repository mode solves one open issue directly (#3108) or groups several
// as native sub-issues of a combined issue for a single PR (#2212).
// Never select or create an issue on the administrative merge path.
if (argv.unsafeForcedAutoMerge !== true) {
  const { resolveRepositoryModeTarget } = await import('../lib/github/repositories/repository-mode.run.mjs');
  const { repositoryModeSelectionFromArgv } = await import('../lib/github/repositories/repository-mode.mjs');
  // Issue #3176: bot-maintained status pages and skip-labeled issues are not work.
  const repositoryMode = await resolveRepositoryModeTarget({ url: issueUrl, log, selection: repositoryModeSelectionFromArgv(argv), dryRun: prepareOnly, verbose: argv.verbose, resumeId: argv.resume || null });
  if (repositoryMode.handled) {
    // Issue #2266: an empty repository is a normal, successful terminal state.
    // Exit 0 so callers do not turn "nothing to do" into a task failure.
    if (repositoryMode.noWork) {
      await safeExit(0, repositoryMode.message || 'Repository has no open issues. Nothing to do.');
    }
    if (repositoryMode.error) {
      await log(`Error: ${repositoryMode.error}`, { level: 'error' });
      await safeExit(1, 'Repository mode failed');
    }
    if (repositoryMode.dryRun) await safeExit(0, 'Dry run: combined issue plan prepared');
    issueUrl = repositoryMode.issueUrl;
    argv['issue-url'] = repositoryMode.issueUrl;
    // Repository mode always asks for deep analysis and always double checks
    // that the pull request lists every issue it is supposed to close.
    Object.assign(argv, repositoryMode.argvOverrides);
  }
}
// Validate GitHub URL using validation module (more thorough check)
const urlValidation = validateGitHubUrl(issueUrl);
if (argv.unsafeForcedAutoMerge === true) {
  const { attemptUnsafeMerge } = await import('../lib/github/merge/unsafe-merge.mjs');
  const result = await attemptUnsafeMerge({ target: urlValidation, argv, githubLib, $, log });
  await safeExit(result.code, result.message, { skipPreExit: true });
}
if (!urlValidation.isValid) {
  await safeExit(1, `Invalid ${hosting.displayName} URL`);
}
const { isIssueUrl, isPrUrl, normalizedUrl, owner, repo, number: urlNumber } = urlValidation;
issueUrl = normalizedUrl || issueUrl;
argv._solveTarget = issueUrl;
const { showResumeCommand } = await import('../lib/agents/claude/runtime/resume-output.mjs');
selectCliTarget({ valid: true, provider: hosting.name, owner, repo });
global.owner = owner;
global.repo = repo;
// Issue #1752: record the source issue as soon as the URL is validated so the pre-exit notifier can still comment on it if a check fails before normal issue-mode setup below.
if (isIssueUrl) {
  global.issueNumber = urlNumber;
}
cleanupContext.owner = owner;
cleanupContext.repo = repo;
if (argv.autoLanguage) {
  const { applyAutoLanguageToArgv } = await import('../lib/i18n/auto-language.mjs');
  await applyAutoLanguageToArgv({ argv, githubLib, owner, repo, number: urlNumber, isIssueUrl, isPrUrl, log });
}
// Initialize i18n from --language / --ui-language / --work-language (or system locale).
const { initI18n } = await import('../lib/i18n/i18n.mjs');
await initI18n({
  language: argv.language,
  uiLanguage: argv.uiLanguage,
  workLanguage: argv.workLanguage,
});
// Setup unhandled error handlers to ensure log path is always shown
const errorHandlerOptions = {
  log,
  cleanErrorMessage,
  absoluteLogPath,
  shouldAttachLogs,
  argv,
  global,
  cleanupContext, // #1845: mutated in place; lets exception handlers auto-commit uncommitted work
  owner: null, // Will be set later when parsed
  repo: null, // Will be set later when parsed
  getLogFile,
  attachLogToGitHub,
  sanitizeLogContent,
  $,
};
process.on('uncaughtException', createUncaughtExceptionHandler(errorHandlerOptions));
process.on('unhandledRejection', createUnhandledRejectionHandler(errorHandlerOptions));
// Validate GitHub URL requirement and options using validation module
if (!(await validateUrlRequirement(issueUrl))) {
  await safeExit(1, 'URL requirement validation failed');
}
if (!(await validateContinueOnlyOnFeedback(argv, isPrUrl, isIssueUrl))) {
  await safeExit(1, 'Feedback validation failed');
}
// Validate model name EARLY - always runs regardless of --skip-tool-connection-check
const tool = argv.tool || 'claude';
if (!prepareOnly && tool === 'codex' && (argv.autoResumeOnLimitReset || argv.autoRestartOnLimitReset)) await (await import('../codex-state/limit-recovery.mjs')).restoreCodexWait(argv, log, safeExit);
// Check before model discovery, CLI freshness and connection probes can launch a native tool.
try {
  const { assertRouterTaskAuthentication } = await import('../lib/router/auth-guard.mjs');
  assertRouterTaskAuthentication({ tool, env: { ...process.env, ...(argv.useRouter === true ? { HIVE_MIND_USE_ROUTER: '1' } : {}) } });
} catch (error) {
  if (!(await exitOnRouterAuthViolation(error, { log, safeExit }))) throw error;
}
// Enforce the audited global surfaces before any native CLI connection probe.
// Disabling repair does not permit execution with known contamination.
{
  const { isAgentConfigAutoRepairEnabled, runAgentConfigAudit } = await import('../lib/agents/config/audit.mjs');
  await runAgentConfigAudit({ tool, env: process.env, autoRepair: !prepareOnly && isAgentConfigAutoRepairEnabled({ argv }), requireClean: !prepareOnly, log, verbose: argv.verbose });
}
// Check CLI freshness before resolving newer model names (#2202). The
// updater skips busy tools and excludes this issue from its process scan.
if (!prepareOnly && argv.toolUpdate !== false) {
  const { describeFreshnessResult, ensureAgenticCliFreshness } = await import('../lib/agents/cli/agentic-cli-freshness.mjs');
  const freshness = await ensureAgenticCliFreshness({ tools: [tool], verbose: argv.verbose, log: message => log(message, { verbose: true }), ignoreTasks: [issueUrl] });
  const freshnessLine = describeFreshnessResult(freshness);
  if (freshnessLine) await log(`🔄 ${freshnessLine}`);
}
await (await import('../lib/cli/solve/models.mjs')).prepareSolveModels(argv, safeExit);
// Perform all system checks (skip tool connection check in dry-run or when --skip-tool-connection-check; model validation always runs)
const skipToolConnectionCheck = prepareOnly || argv.skipToolConnectionCheck || argv.toolConnectionCheck === false;
const { cascadePlaywrightMcpDisable, ensureSolvePlaywrightMcpReady } = await import('../lib/playwright/mcp.mjs');
await cascadePlaywrightMcpDisable(argv, log);
if (!(await performSystemChecks(argv.minDiskSpace || 10240, skipToolConnectionCheck, argv.model, argv))) {
  // Issue #2160: an exhausted host disk is an environment condition. Requeue via EX_TEMPFAIL.
  if (argv.systemCheckFailure?.check === 'disk-space') {
    const { EXIT_CODE_INSUFFICIENT_DISK_SPACE } = await import('../lib/resources/disk-guard.mjs');
    const { availableMB, requiredMB } = argv.systemCheckFailure;
    await safeExit(EXIT_CODE_INSUFFICIENT_DISK_SPACE, `Insufficient disk space on this host (${availableMB}MB available, ${requiredMB}MB required) — the issue itself was not attempted`, { skipPreExit: true });
  }
  const accessFailure = argv.systemCheckFailure?.check === 'claude-organization-hold' ? argv.systemCheckFailure.info : null;
  if (accessFailure && isPrUrl) global.prNumber = urlNumber;
  await safeExit(1, accessFailure ? `${SUBSCRIPTION_BLOCKED_MARKER} — ${formatSubscriptionErrorSummary(accessFailure)}` : 'System checks failed', { failureActionSection: accessFailure ? formatSubscriptionFailureActions(accessFailure) : null });
}
// Playwright MCP preflight is local/free and stays independent from paid tool connection checks.
if (!prepareOnly && argv.playwrightMcp !== false) {
  const playwrightMcpPreflight = await ensureSolvePlaywrightMcpReady({ argv, log });
  if (!playwrightMcpPreflight.ok) {
    await safeExit(1, 'Playwright MCP preflight failed');
  }
} else if (prepareOnly && argv.playwrightMcp !== false) {
  await log('⏩ Skipping Playwright MCP preflight (dry-run mode)', { verbose: true });
}
// URL validation debug logging
if (argv.verbose) {
  await log('📋 URL validation:', { verbose: true });
  await log(`   Input URL: ${issueUrl}`, { verbose: true });
  await log(`   Is Issue URL: ${!!isIssueUrl}`, { verbose: true });
  await log(`   Is PR URL: ${!!isPrUrl}`, { verbose: true });
}
const claudePath = argv.executeToolWithBun ? 'bunx claude' : process.env.CLAUDE_PATH || 'claude';
// Note: owner, repo, and urlNumber are extracted from validateGitHubUrl() above Accept pending invitation BEFORE any access checks (auto-fork, permissions, entity validation)
const autoAcceptInvite = !prepareOnly && argv.autoAcceptInvite;
if (autoAcceptInvite) {
  await autoAcceptInviteForRepo(owner, repo, log, argv.verbose);
}
// Handle --auto-fork option: automatically fork public repositories without write access
if (!prepareOnly) await handleAutoForkOption({ owner, repo, argv, safeExit });
// Permission check BEFORE entity validation (#1552): avoids false 404 on private repos without access
const { checkRepositoryWritePermission } = githubLib;
const hasWriteAccess = !prepareOnly && (await checkRepositoryWritePermission(owner, repo, { useFork: argv.fork, issueUrl }));
if (!prepareOnly && !hasWriteAccess) {
  await log('');
  await log('❌ Cannot proceed without repository write access or --fork option', { level: 'error' });
  await safeExit(1, 'Permission check failed');
}
// Issue #1552: Validate entity existence AFTER permissions (cascade: user/org → repo → issue/PR)
const entityCheck = await (await import('../lib/github/entity-validation.mjs')).validateGitHubEntityExistence({ owner, repo, number: urlNumber, type: isIssueUrl ? 'issue' : isPrUrl ? 'pull' : undefined, baseBranch: argv.baseBranch, verbose: argv.verbose, autoAcceptInvite: !!autoAcceptInvite });
if (!entityCheck.valid) {
  await log(`\n❌ ${entityCheck.error}\n`, { level: 'error' });
  await safeExit(1, `${hosting.displayName} entity unavailable (${entityCheck.level})`);
}
// Detect repository visibility once and reuse for downstream decisions (auto-cleanup default + Issue #1716 private-repo fork bypass)
const { detectRepositoryVisibility } = githubLib;
const { isPublic: isRepoPublic } = await detectRepositoryVisibility(owner, repo);
if (argv.autoCleanup === undefined) {
  // For public repos: keep temp directories (default false) For private repos: clean up temp directories (default true)
  argv.autoCleanup = !isRepoPublic;
  // Issue #2160: remember that this was a default, not a flag, so the "keeping directory"
  // message at the end of the session can say why the workspace is being kept.
  argv.autoCleanupSource = 'repository-visibility-default';
  if (argv.verbose) {
    await log(`   Auto-cleanup default: ${argv.autoCleanup} (repository is ${isRepoPublic ? 'public' : 'private'})`, {
      verbose: true,
    });
  }
}
// Issue #1716: When the upstream repository is private and the user has direct write access, fork-based workflows should be skipped — even if the existing PR was originally created from a fork. Forks of private repositories often become inaccessible (renamed, deleted, parent re-private'd) and there's no reason to use them when we can push branches and PRs to the upstream repo.
const skipForkForPrivateUpstream = !isRepoPublic && !argv.fork && hasWriteAccess;
// Issue #2175: resolve mode, fork and linked issue together.
const solveMode = await import('../lib/cli/solve/mode.mjs');
const { claimPullRequest } = await import('../recovery/ownership.mjs');
// Issues and pulls share GitHub's number space. Serialize discovery and
// publication too, when there is no pull number to lock yet.
if (!prepareOnly && argv.autoContinue && isIssueUrl) await claimPullRequest({ owner, repo, prNumber: urlNumber });
const resolvedMode = await solveMode.resolveSolveMode({ argv, owner, repo, urlNumber, issueUrl, isIssueUrl, isPrUrl, skipForkForPrivateUpstream, shouldAttachLogs, log, safeExit, githubLib, processAutoContinueForIssue, $, reportError, cleanErrorMessage });
const { issueNumber, prBranch, mergeStateStatus, prState, forkOwner, forkRepoName, isContinueMode } = resolvedMode;
// `prNumber` is reassigned below when auto-PR creation opens the pull request.
let prNumber = resolvedMode.prNumber;
if (!prepareOnly && prNumber) await claimPullRequest({ owner, repo, prNumber });
// Issues #1212, #1462: Store issueNumber globally for error handlers (attach failure logs to issue when no PR exists)
global.issueNumber = issueNumber;
// Issues #1595 and #1596: detect the issue type so analysis and logging prompts use bug vs feature/task wording.
if (isIssueTypeAwarePromptEnabled(argv) && issueNumber) argv.issueType = await fetchIssueType({ owner, repo, issueNumber, $, log });
const workspaceInfo = argv.enableWorkspaces ? { owner, repo, issueNumber } : null;
const { tempDir, workspaceTmpDir, needsClone } = await setupTempDirectory(argv, workspaceInfo);
cleanupContext.argv = argv;
if (prNumber) cleanupContext.prNumber = prNumber;
let limitReached = false;
let autoMergeResult = null;
let verificationError = null;
let publicationIncomplete = false;
let sessionId = null;
let branchName = null;
const finalizeDevelopmentLog = createDevelopmentLogFinalizer({
  collect: collectAndCommitDevelopmentLogArtifacts,
  getParams: () => ({ enabled: !prepareOnly && isDevelopmentLogEnabled(argv), repositoryPath: tempDir, logFile: getLogFile(), issueNumber, prNumber, tool: argv.tool || 'claude', sessionId, branchName, rawCommand, $, log }), // prettier-ignore
});
let phase = 'repository setup';
try {
  const { forkedRepo } = await setupRepositoryAndClone({
    argv,
    owner,
    repo,
    forkOwner,
    forkRepoName,
    tempDir,
    isContinueMode,
    issueUrl,
    log,
    formatAligned,
    $,
    needsClone,
  });
  cleanupContext.diskDiagnostics = { beforeBytes: await recordAfterCloneSize({ tempDir, log }) };
  await recordResourceSnapshot({ phase: RESOURCE_PHASE_AFTER_CLONE, log, diskPath: '/', label: 'after repository clone' });
  phase = 'checkout validation';
  let cloneStatus = null;
  const defaultBranch = await verifyDefaultBranchAndStatus({
    needsClone,
    tempDir,
    log,
    formatAligned,
    $,
    argv,
    owner,
    repo,
    issueUrl,
    onCloneStatus: result => (cloneStatus = result), // issue #4063: a dirty fresh clone is reported to the AI, not fatal
  });
  cleanupContext.tempDir = tempDir; // Only validated checkouts are eligible for cleanup and recovery.
  phase = 'branch setup';
  branchName = await createOrCheckoutBranch({
    isContinueMode,
    prBranch,
    issueNumber,
    tempDir,
    defaultBranch,
    argv,
    log,
    formatAligned,
    $,
    crypto,
    owner,
    repo,
    prNumber,
  });
  cleanupContext.branchName = branchName;
  phase = 'work session';
  // Auto-merge default branch to pull request branch if enabled
  let autoMergeFeedbackLines = [];
  if (!prepareOnly && isContinueMode && argv['auto-merge-default-branch-to-pull-request-branch']) {
    await log(`\n${formatAligned('🔀', 'Auto-merging:', `Merging ${defaultBranch} into ${branchName}`)}`);
    try {
      const mergeResult = await $({ cwd: tempDir })`git merge ${defaultBranch} --no-edit`;
      if (mergeResult.code === 0) {
        await log(`${formatAligned('✅', 'Merge successful:', 'Pushing merged branch...')}`);
        const pushResult = await $({ cwd: tempDir })`git push origin ${branchName} 2>&1`;
        if (pushResult.code === 0) {
          await log(`${formatAligned('✅', 'Push successful:', 'Branch updated with latest changes')}`);
        } else {
          await log(`${formatAligned('⚠️', 'Push failed:', 'Merge completed but push failed')}`, { level: 'warning' });
          await log(`  Error: ${commandOutput(pushResult) || 'Unknown error'}`, { level: 'warning' });
        }
      } else {
        // Merge failed - likely due to conflicts
        await log(`${formatAligned('⚠️', 'Merge failed:', 'Conflicts detected')}`, { level: 'warning' });
        autoMergeFeedbackLines.push('');
        autoMergeFeedbackLines.push(promptText('prompt.templates.solve.module.text1'));
        autoMergeFeedbackLines.push(promptText('prompt.templates.solve.module.text2', { defaultBranch: String(defaultBranch) }));
        autoMergeFeedbackLines.push(promptText('prompt.templates.solve.module.text3'));
        autoMergeFeedbackLines.push('');
      }
    } catch (mergeError) {
      await log(`${formatAligned('❌', 'Merge error:', mergeError.message)}`, { level: 'error' });
      autoMergeFeedbackLines.push('');
      autoMergeFeedbackLines.push(promptText('prompt.templates.solve.module.text4'));
      autoMergeFeedbackLines.push(promptText('prompt.templates.solve.module.text5', { defaultBranch: String(defaultBranch), value2: String(mergeError.message) }));
      autoMergeFeedbackLines.push(promptText('prompt.templates.solve.module.text6'));
      autoMergeFeedbackLines.push('');
    }
  }
  // Initialize PR variables early
  let prUrl = null;
  // In continue mode, we already have the PR details
  if (isContinueMode) {
    // Issue #2158: auto-continue can discover a PR while the input remains an
    // issue URL. Passing that issue URL as "Your prepared Pull Request" sent
    // the first Formal AI attempt to the wrong GitHub entity.
    //
    // Issue #2170: continue mode does not imply a PR exists. --auto-continue
    // also resumes a leftover `issue-<n>-<hash>` branch that never got a PR,
    // and then prNumber is null. Building the URL unconditionally threw
    // "A GitHub pull request URL requires owner, repo, and a positive integer
    // number" and killed the run right after checkout. The PR is created a few
    // lines below by handleAutoPrCreation, which sets both prUrl and prNumber.
    prUrl = githubLib.buildGitHubPullRequestUrlOrNull({ owner, repo, number: prNumber });
    if (!prUrl) {
      await log(formatAligned('ℹ️', 'Continue mode:', 'Resuming an existing branch that has no pull request yet'));
      if (!prepareOnly) await log(formatAligned('', 'Pull request:', 'Will be created before the tool session starts', 2));
    }
  }
  // Handle auto PR creation using the new module
  const autoPrResult = await handleAutoPrCreation({
    argv,
    tempDir,
    branchName,
    issueNumber,
    owner,
    repo,
    defaultBranch,
    forkedRepo,
    isContinueMode,
    prNumber,
    log,
    formatAligned,
    $,
    reportError,
    path,
    fs,
  });
  let claudeCommitHash = null;
  if (autoPrResult) {
    prUrl = autoPrResult.prUrl;
    if (autoPrResult.prNumber) {
      if (!prepareOnly && autoPrResult.prNumber !== prNumber) await claimPullRequest({ owner, repo, prNumber: autoPrResult.prNumber });
      prNumber = autoPrResult.prNumber;
    }
    if (autoPrResult.claudeCommitHash) {
      claudeCommitHash = autoPrResult.claudeCommitHash;
    }
  }
  if (prNumber) cleanupContext.prNumber = prNumber;
  if (!prepareOnly && prNumber) {
    const { beginDecision } = await import('../recovery/terminal.mjs');
    const key = beginDecision({ provider: hosting.name, owner, repo, prNumber, issueNumber });
    if (key) await log('Solve evidence ID ' + key, { verbose: true });
  }
  const { branchPushRepository } = await import('../lib/git-hosting/push-repository.mjs');
  argv.workRepository = argv.pullRequestHeadRepository || (await branchPushRepository({ $, tempDir, branchName })) || forkedRepo;
  // CRITICAL: Validate that we have a PR number when required This prevents continuing without a PR when one was supposed to be created
  if (!prepareOnly && (isContinueMode || argv.autoPullRequestCreation) && !prNumber) {
    await handleNoPrAvailableError({ isContinueMode, tempDir, issueNumber, issueUrl, owner, repo, log, formatAligned });
  }
  const enforceRequestedBaseBranch = () => ensurePullRequestBaseBranch({ owner, repo, prNumber, argv, log, formatAligned, $ });
  if (!prepareOnly) await enforceRequestedBaseBranch();
  if (isContinueMode && prNumber) {
    await log(`\n${formatAligned('🔄', 'Continue mode:', 'ACTIVE')}`);
    await log(formatAligned('', 'Using existing PR:', `#${prNumber}`, 2));
    await log(formatAligned('', 'PR URL:', prUrl, 2));
  } else if (!prepareOnly && !argv.autoPullRequestCreation) {
    await log(`\n${formatAligned('⏭️', 'Auto PR creation:', 'DISABLED')}`);
    await log(formatAligned('', 'Workflow:', 'AI will create the PR', 2));
  }
  // Without an explicit restart/resume type, continuing an existing branch is a manual resume.
  const sessionType = argv.sessionType || (isContinueMode ? SESSION_TYPES.RESUME : SESSION_TYPES.NEW);
  await recheckForkSession({ argv, owner, repo, prNumber, $, log, safeExit, githubLib });
  const workStartTime = await startWorkSession({
    isContinueMode,
    prNumber,
    argv,
    log,
    formatAligned,
    $,
    sessionType,
  });
  // Prepare feedback and timestamps using the new module
  const { feedbackLines: preparedFeedbackLines, referenceTime } = await prepareFeedbackAndTimestamps({
    prNumber,
    branchName,
    owner,
    repo,
    issueNumber,
    isContinueMode,
    mergeStateStatus,
    prState,
    argv,
    log,
    formatAligned,
    cleanErrorMessage,
    tempDir,
    $,
  });
  // Initialize feedback lines: auto-merge feedback, prepared feedback, then uncommitted changes
  // Issues #4063/#4082: the after-clone notice and the git hooks that cannot run here go in cloneStatusLines (feedbackLines only reach the prompt in continue mode)
  const cloneStatusLines = [...(cloneStatus?.promptLines || []), ...(await (await import('../lib/git/hooks-preflight.mjs')).runGitHooksPreflight({ tempDir, log })).promptLines];
  let feedbackLines = null;
  if (autoMergeFeedbackLines?.length > 0) (feedbackLines ??= []).push(...autoMergeFeedbackLines);
  if (preparedFeedbackLines?.length > 0) (feedbackLines ??= []).push(...preparedFeedbackLines);
  if (isContinueMode) feedbackLines = await (await import('../lib/recovery/recovery-branch-restore.mjs')).withRestoredRecoveryBranchWork(feedbackLines, { tempDir, branchName, $, log }); // Issue #4079: before the uncommitted-changes check
  const uncommittedFeedbackLines = await checkUncommittedChanges({ tempDir, argv, log, $, needsClone, afterCloneStatus: cloneStatus?.statusOutput });
  if (uncommittedFeedbackLines?.length > 0) (feedbackLines ??= []).push(...uncommittedFeedbackLines);
  feedbackLines = withForkSecurityNote(argv, feedbackLines);
  // Check for fork actions
  const forkActionsUrl = await checkForkActions({
    argv,
    forkedRepo,
    branchName,
    log,
    formatAligned,
    $,
  });
  // Execute tool command with all prompts and settings
  let toolResult;
  if (!prepareOnly) {
    await (await import('../lib/github/comments/session-changes.mjs')).captureSessionChangeBaseline({ tempDir, $, log, logFile: getLogFile(), owner, repo, issueNumber, prNumber, model: argv.model, trackRun: true }); // #3211
    beginWorkingSession(); // Issue #1823: defer a shutdown interrupt until the AI tool finishes its turn.
    (await import('../lib/cli/solve/progress.mjs')).emitSolveProgress({ phase: 'executing', since: new Date().toISOString() }); // Issue #4091
  }
  if (argv.useAgentCommander) {
    // Ensure agent-commander is available
    if (!agentCommanderLib) {
      agentCommanderLib = await import('../lib/agents/tools/agent-commander.mjs');
    }
    const isAvailable = await agentCommanderLib.isAgentCommanderAvailable();
    if (!isAvailable) {
      await log('\n[agent-commander] agent-commander is not installed.', { level: 'error' });
      await log('   Install it with: npm install agent-commander', { level: 'error' });
      await log('   Or remove the --use-agent-commander flag to use embedded tool logic.', { level: 'error' });
      await safeExit(1, 'agent-commander not available');
    }
    await log(`\n[agent-commander] Using agent-commander for ${argv.tool || 'claude'} execution`);
    toolResult = await agentCommanderLib.executeWithAgentCommander({
      issueUrl,
      issueNumber,
      prNumber,
      prUrl,
      branchName,
      tempDir,
      workspaceTmpDir,
      isContinueMode,
      mergeStateStatus,
      forkedRepo,
      feedbackLines,
      cloneStatusLines,
      forkActionsUrl,
      owner,
      repo,
      argv,
      log,
      setLogFile,
      getLogFile,
      formatAligned,
      getResourceSnapshot,
      $,
    });
  } else if (['opencode', 'codex', 'agent', 'gemini', 'qwen', 'antigravity'].includes(argv.tool)) {
    const toolDispatch = {
      opencode: { lib: '../lib/agents/tools/opencode.mjs', execFn: 'executeOpenCode', envVar: 'OPENCODE_PATH', defaultBin: 'opencode', pathKey: 'opencodePath' },
      codex: { lib: '../lib/agents/tools/codex.mjs', execFn: 'executeCodex', envVar: 'CODEX_PATH', defaultBin: 'codex', pathKey: 'codexPath' },
      agent: { lib: '../lib/agents/tools/agent.mjs', execFn: 'executeAgent', envVar: 'AGENT_PATH', defaultBin: 'agent', pathKey: 'agentPath' },
      antigravity: { lib: '../lib/agents/tools/antigravity.mjs', execFn: 'executeAntigravity', envVar: 'ANTIGRAVITY_PATH', defaultBin: 'agy', pathKey: 'antigravityPath' },
      gemini: { lib: '../lib/agents/tools/gemini.mjs', execFn: 'executeGemini', envVar: 'GEMINI_PATH', defaultBin: 'gemini', pathKey: 'geminiPath' },
      qwen: { lib: '../lib/agents/tools/qwen.mjs', execFn: 'executeQwen', envVar: 'QWEN_PATH', defaultBin: 'qwen', pathKey: 'qwenPath' },
    }[argv.tool];
    const toolLib = await import(toolDispatch.lib);
    toolResult = await toolLib[toolDispatch.execFn]({
      issueUrl,
      issueNumber,
      prNumber,
      prUrl,
      branchName,
      tempDir,
      workspaceTmpDir,
      isContinueMode,
      mergeStateStatus,
      forkedRepo,
      feedbackLines,
      cloneStatusLines,
      forkActionsUrl,
      owner,
      repo,
      argv,
      log,
      setLogFile,
      getLogFile,
      formatAligned,
      getResourceSnapshot,
      [toolDispatch.pathKey]: process.env[toolDispatch.envVar] || toolDispatch.defaultBin,
      $,
    });
  } else {
    // Default to Claude
    const claudeResult = await executeClaude({
      issueUrl,
      issueNumber,
      prNumber,
      prUrl,
      branchName,
      tempDir,
      workspaceTmpDir,
      isContinueMode,
      mergeStateStatus,
      forkedRepo,
      feedbackLines,
      cloneStatusLines,
      forkActionsUrl,
      owner,
      repo,
      argv,
      log,
      setLogFile,
      getLogFile,
      formatAligned,
      getResourceSnapshot,
      claudePath,
      $,
    });
    toolResult = claudeResult;
  }
  if (toolResult.preparedOnly) await safeExit(0, 'Command prepared', { skipPreExit: true });
  if (prepareOnly) await safeExit(1, formatToolExecutionFailure({ tool, toolResult }), { skipPreExit: true });
  await (await import('../lib/github/comments/session-changes.mjs')).finishSessionChanges();
  toolResult = await classifySessionResult({ toolResult, argv, owner, repo, prNumber, $, log, tempDir });
  // Issue #2190: the router auth guard killed the CLI (the task used a credential other than its router token).
  // Not a tool failure to retry — a security stop, with its own exit code so the supervisor can tell it apart.
  if (toolResult?.routerAuthViolation) {
    const { EXIT_CODE_ROUTER_AUTH_VIOLATION, formatRouterAuthViolation } = await import('../lib/router/auth-guard.mjs');
    await log(`❌ ${formatRouterAuthViolation(toolResult.routerAuthViolation)}`, { level: 'error' });
    await safeExit(EXIT_CODE_ROUTER_AUTH_VIOLATION, 'Router auth guard: the task tried to use a credential other than its router token (issue #2190)');
  }
  try {
    await recordAfterAgentSize({ tempDir, beforeBytes: cleanupContext.diskDiagnostics?.beforeBytes ?? null, log });
  } catch (diskError) {
    await log(`⚠️  Disk-size measurement failed: ${cleanErrorMessage(diskError)}`, { level: 'warning', verbose: true });
  }
  await recordResourceSnapshot({ phase: RESOURCE_PHASE_AFTER_AGENT, log, diskPath: '/', label: 'after AI execution' });
  // Issue #1823: Mark the end of the AI working session. If a graceful-shutdown interrupt arrived during the session (deferred by the working-session guard), honor it now: auto-commit any uncommitted changes and exit gracefully — only AFTER the AI tool has fully finished its turn.
  const workingSessionState = endWorkingSession();
  if (workingSessionState.shutdownRequested) {
    const shutdownExitCode = workingSessionState.shutdownSignal === 'SIGINT' ? 130 : 143;
    await log('\n🛑 Graceful shutdown requested during the AI working session — the session has finished.', { level: 'warning' });
    await log('   Auto-committing any uncommitted changes, then shutting down...', { level: 'warning' });
    try {
      await interruptWrapper('SIGTERM');
    } catch (interruptError) {
      await log(`⚠️  Auto-commit on graceful shutdown failed: ${cleanErrorMessage(interruptError)}`, { level: 'warning' });
    }
    // Graceful shutdown is NOT a failure: skip the pre-exit failure notifier so no spurious "solver failed" comment is posted (issue #1823: no errors on graceful shutdown).
    await safeExit(shutdownExitCode, 'Graceful shutdown after AI working session', { skipPreExit: true });
  }
  const { success } = toolResult;
  sessionId = toolResult.sessionId;
  let anthropicTotalCostUSD = toolResult.anthropicTotalCostUSD;
  let publicPricingEstimate = toolResult.publicPricingEstimate; // Used by agent tool
  let pricingInfo = toolResult.pricingInfo; // Used by agent tool for detailed pricing
  let errorDuringExecution = toolResult.errorDuringExecution || false;
  let resultSummary = toolResult.resultSummary || null;
  let resultModelUsage = toolResult.resultModelUsage || null;
  let streamTokenUsage = toolResult.streamTokenUsage || null;
  let subAgentCalls = toolResult.subAgentCalls || null; // Issue #1590
  // Issue #2247 (H3): fingerprint the primary session too, so the very first
  // auto-restart is refused when it reproduces this session exactly, instead of
  // needing two restarts to notice.
  const { captureSessionOutcome } = await import('../lib/sessions/progress.mjs');
  await captureSessionOutcome({ tempDir, toolResult, $, log, logFile: getLogFile(), label: 'Primary session' });
  const refreshAntigravityUsage = () => {
    if (!isAntigravityTool(argv.tool)) return;
    // Keep the estimate and model rows from the same iteration, including $0 and unknown prices.
    ({ publicPricingEstimate = null, pricingInfo = null, resultModelUsage = null } = withLatestLogUsage({}));
  };
  const applyRestartResult = result => {
    if (!result) return;
    sessionId = result.sessionId || sessionId;
    anthropicTotalCostUSD = result.anthropicTotalCostUSD || anthropicTotalCostUSD;
    publicPricingEstimate = result.publicPricingEstimate || publicPricingEstimate;
    pricingInfo = result.pricingInfo || pricingInfo;
    refreshAntigravityUsage();
  };
  limitReached = toolResult.limitReached;
  cleanupContext.limitReached = limitReached;
  if (sessionId && (argv.resumeOnAutoRestart || argv['resume-on-auto-restart'])) {
    global.previousSessionId = sessionId;
    if (argv.verbose) {
      await log(`Session ID stored for auto-restart resume: ${sessionId}`, { verbose: true });
    }
  }
  // Capture limit reset time and timezone globally for downstream handlers (auto-continue, cleanup decisions)
  if (toolResult && toolResult.limitResetTime) {
    global.limitResetTime = toolResult.limitResetTime;
  }
  if (toolResult && toolResult.limitTimezone) {
    global.limitTimezone = toolResult.limitTimezone;
  }
  // Handle limit reached scenario
  if (limitReached) {
    // Check for both auto-resume (maintains context) and auto-restart (fresh start) See: https://github.com/link-assistant/hive-mind/issues/1152
    const shouldAutoResumeOnReset = argv.autoResumeOnLimitReset;
    const shouldAutoRestartOnReset = argv.autoRestartOnLimitReset;
    const shouldAutoContinueOnReset = shouldAutoResumeOnReset || shouldAutoRestartOnReset;
    // If limit was reached but neither auto-resume nor auto-restart is enabled, fail immediately
    if (!shouldAutoContinueOnReset) {
      const { commitUncommittedChangesOnCriticalError, preservationNote } = await import('../lib/git/critical-error-commit.mjs');
      const { criticalErrorRecovery } = await import('../lib/config/config.mjs');
      if (criticalErrorRecovery.autoCommitUncommittedChanges || argv.tool === 'antigravity') global.failurePreservationNote = preservationNote(await commitUncommittedChangesOnCriticalError({ tempDir, branchName, $, log, reason: 'usage limit reached' }));
      await log('\n❌ USAGE LIMIT REACHED!');
      await log('   The AI tool has reached its usage limit.');
      // Always show manual resume command in console so users can resume after limit resets
      if (sessionId) {
        const resetTime = global.limitResetTime;
        const timezone = global.limitTimezone || null;
        await log('');
        await log(`📁 Working directory: ${tempDir}`);
        await log(`📌 Session ID: ${sessionId}`);
        if (resetTime) {
          // Format reset time with relative time and UTC for better user understanding See: https://github.com/link-assistant/hive-mind/issues/1152
          const formattedResetTime = formatResetTimeWithRelative(resetTime, timezone);
          await log(`⏰ Limit resets at: ${formattedResetTime}`);
        }
        await log('');
        await showResumeCommand(sessionId, tempDir, claudePath, argv.model, log, argv);
      }
      // If --attach-logs is enabled and we have a PR, attach logs with usage limit details
      if (shouldAttachLogs && sessionId && prNumber) {
        await log('\n📄 Attaching logs to Pull Request...');
        try {
          // Build Claude CLI resume command
          const tool = argv.tool || 'claude';
          const resumeCommand = tool === 'claude' ? buildClaudeResumeCommand({ tempDir, sessionId, model: argv.model }) : sessionId ? buildSolveResumeCommand({ issueUrl, sessionId, tool, model: argv.model, fallbackModel: argv.fallbackModel, tempDir, extraArgs: argv._solveResumeExtraArgs }) : null;
          const logUploadSuccess = await attachLogToGitHub({
            logFile: getLogFile(),
            targetType: 'pr',
            targetNumber: prNumber,
            owner,
            repo,
            $,
            log,
            sanitizeLogContent,
            // Mark this as a usage limit case for proper formatting
            isUsageLimit: true,
            leadingSection: global.failurePreservationNote,
            limitResetTime: global.limitResetTime,
            toolName: getToolDisplayName(argv.tool),
            resumeCommand,
            sessionId,
            argv,
            requestedModel: argv.originalModel || argv.model,
            tool: argv.tool || 'claude',
            resultModelUsage, // Issue #1454: accurate multi-model display
          });
          if (logUploadSuccess) {
            markFailureNotificationPosted('pr');
            await log('  ✅ Logs uploaded successfully');
          } else {
            // Issue #1212: Always show log upload failures (not just verbose)
            await log('  ⚠️  Failed to upload logs');
          }
        } catch (uploadError) {
          // Issue #1212: Always show log upload errors (not just verbose)
          await log(`  ⚠️  Error uploading logs: ${uploadError.message}`);
        }
      } else if (prNumber) {
        // Fallback: Post simple failure comment (no CLI commands in GitHub comments, only mention option)
        try {
          const resetTime = global.limitResetTime;
          // Issue #942: do not embed CLI commands in GitHub comments. Users interact via the Telegram bot, not the CLI. The full resume commands (interactive/autonomous/solve) live in the attached logs.
          const resumeSection = sessionId ? `Session ID: \`${sessionId}\`\n\nUse the \`--auto-resume-on-limit-reset\` or \`--auto-restart-on-limit-reset\` option to automatically resume when the limit resets.` : 'Use the `--auto-resume-on-limit-reset` or `--auto-restart-on-limit-reset` option to automatically resume when the limit resets.';
          // Format the reset time with relative time and UTC conversion if available
          const timezone = global.limitTimezone || null;
          const formattedResetTime = resetTime ? formatResetTimeWithRelative(resetTime, timezone) : null;
          const failureComment = formattedResetTime ? `❌ **${USAGE_LIMIT_REACHED_MARKER}**\n\nThe AI tool has reached its usage limit. The limit will reset at: **${formattedResetTime}**\n\n${resumeSection}` : `❌ **${USAGE_LIMIT_REACHED_MARKER}**\n\nThe AI tool has reached its usage limit. Please wait for the limit to reset.\n\n${resumeSection}`;
          const posted = await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: [failureComment, global.failurePreservationNote].filter(Boolean).join('\n\n') });
          if (posted.ok) {
            markFailureNotificationPosted('pr');
            await log(`   Posted failure comment to PR${posted.commentId ? ` (id=${posted.commentId})` : ''}`);
          }
        } catch (error) {
          await log(`   Warning: Could not post failure comment: ${cleanErrorMessage(error)}`, { verbose: true });
        }
      }
      await safeExit(1, 'Usage limit reached - use --auto-resume-on-limit-reset or --auto-restart-on-limit-reset to wait for reset');
    } else {
      // auto-resume-on-limit-reset or auto-restart-on-limit-reset is enabled - attach logs and/or post waiting comment Determine the mode type for comment formatting
      const limitContinueMode = shouldAutoRestartOnReset || !sessionId ? 'restart' : 'resume';
      if (prNumber && global.limitResetTime) {
        // If --attach-logs is enabled, upload logs with usage limit details
        if (shouldAttachLogs && sessionId) {
          await log('\n📄 Attaching logs to Pull Request (auto-continue mode)...');
          try {
            // Build Claude CLI resume command (only for logging, not shown to users when auto-resume is enabled)
            const tool = argv.tool || 'claude';
            const resumeCommand = tool === 'claude' ? buildClaudeResumeCommand({ tempDir, sessionId, model: argv.model }) : sessionId ? buildSolveResumeCommand({ issueUrl, sessionId, tool, model: argv.model, fallbackModel: argv.fallbackModel, tempDir, extraArgs: argv._solveResumeExtraArgs }) : null;
            const logUploadSuccess = await attachLogToGitHub({
              logFile: getLogFile(),
              targetType: 'pr',
              targetNumber: prNumber,
              owner,
              repo,
              $,
              log,
              sanitizeLogContent,
              // Mark this as a usage limit case for proper formatting
              isUsageLimit: true,
              limitResetTime: global.limitResetTime,
              toolName: getToolDisplayName(argv.tool),
              resumeCommand,
              sessionId,
              // Tell attachLogToGitHub that auto-resume is enabled to suppress CLI commands in the comment See: https://github.com/link-assistant/hive-mind/issues/1152
              isAutoResumeEnabled: true,
              autoResumeMode: limitContinueMode,
              argv,
              requestedModel: argv.originalModel || argv.model,
              tool: argv.tool || 'claude',
              resultModelUsage, // Issue #1454: accurate multi-model display
            });
            if (logUploadSuccess) {
              await log('  ✅ Logs uploaded successfully');
            } else {
              // Issue #1212: Always show log upload failures (not just verbose)
              await log('  ⚠️  Failed to upload logs');
            }
          } catch (uploadError) {
            // Issue #1212: Always show log upload errors (not just verbose)
            await log(`  ⚠️  Error uploading logs: ${uploadError.message}`);
          }
        } else {
          // Fallback: Post simple waiting comment if logs are not attached
          try {
            // Calculate wait time in d:h:m:s format
            const validation = await import('../lib/cli/solve/validation.mjs');
            const { calculateWaitTime } = validation;
            const waitMs = calculateWaitTime(global.limitResetTime, global.limitTimezone || null);
            const formatWaitTime = ms => {
              const seconds = Math.floor(ms / 1000);
              const minutes = Math.floor(seconds / 60);
              const hours = Math.floor(minutes / 60);
              const days = Math.floor(hours / 24);
              const s = seconds % 60;
              const m = minutes % 60;
              const h = hours % 24;
              return `${days}:${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
            };
            // For waiting comments, don't show CLI commands since auto-continue will handle it automatically See: https://github.com/link-assistant/hive-mind/issues/1152
            // Issue #2492: the heading already says the limit was reached; state the continuation once.
            const continueDescription = limitContinueMode === 'restart' ? 'The session will restart (fresh context) when the limit resets.' : 'The session will resume (previous context kept) when the limit resets.';
            // Format reset time with relative time and UTC for better user understanding See: https://github.com/link-assistant/hive-mind/issues/1236
            const waitingResetTimeFormatted = formatResetTimeWithRelative(global.limitResetTime, global.limitTimezone || null) || global.limitResetTime;
            const waitingComment = `⏳ **${USAGE_LIMIT_REACHED_MARKER} - Waiting to ${limitContinueMode === 'restart' ? 'Restart' : 'Continue'}**\n\n**Reset time:** ${waitingResetTimeFormatted}\n**Wait time:** ${formatWaitTime(waitMs)} (days:hours:minutes:seconds)\n\n${continueDescription}${sessionId ? `\n\nSession ID: \`${sessionId}\`` : ''}`;
            const posted = await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: waitingComment });
            if (posted.ok) {
              await log(`   Posted waiting comment to PR${posted.commentId ? ` (id=${posted.commentId})` : ''}`);
            }
          } catch (error) {
            await log(`   Warning: Could not post waiting comment: ${cleanErrorMessage(error)}`, { verbose: true });
          }
        }
      }
    }
  }
  // Skip failure exit if limit reached with auto-resume (continues to showSessionSummary/autoContinueWhenLimitResets)
  // Issue #2492: --auto-restart-on-limit-reset alone must skip it too, or the run fails after the comment promised a restart.
  const shouldSkipFailureExitForAutoLimitContinue = (limitReached && (argv.autoResumeOnLimitReset || argv.autoRestartOnLimitReset) && (argv.tool !== 'antigravity' || global.limitResetTime)) || toolResult.restartWithFeedback; // Issue #2316: the restart loop runs the next session with feedback
  if ((!success || errorDuringExecution) && !shouldSkipFailureExitForAutoLimitContinue) {
    // Issue #942: show all three resume options on failure for richer guidance.   1. Interactive claude  - opens Claude Code interactively (claude only)   2. Autonomous claude   - one-shot claude --resume w/ --dangerously-skip-permissions -p (claude only)   3. Solve resume        - re-enters solve.mjs with --resume, preserving tool/model/dir
    const toolForFailure = argv.tool || 'claude';
    // Issue #1845: surface the core error instead of just "<TOOL> execution failed" (terminal + comment).
    const toolFailureMessage = formatToolExecutionFailure({ tool: toolForFailure, toolResult });
    // Issue #2161: account blocks are terminal. Prefer the adapter's structured
    // diagnosis and classify the error text when the adapter supplies none.
    const subscriptionInfo = toolResult?.subscriptionError || detectSubscriptionError({ message: extractToolErrorCore({ toolResult }) || toolFailureMessage, tool: toolForFailure });
    const resumableAccessSessionId = subscriptionInfo ? toolResult.resumableSessionId : null;
    const accessResumeCommand = resumableAccessSessionId && issueUrl ? buildSolveResumeCommand({ issueUrl, sessionId: resumableAccessSessionId, tool: toolForFailure, model: argv.model, fallbackModel: argv.fallbackModel, tempDir, extraArgs: argv._solveResumeExtraArgs }) : null;
    const failureActionSection = subscriptionInfo ? formatSubscriptionFailureActions(subscriptionInfo, { resumableSessionId: resumableAccessSessionId }) : null;
    // Issue #2263: record failure before recovery so later safety nets cannot mark the PR ready.
    if (prNumber) {
      const { ensurePullRequestStaysDraftAfterFailure } = await import('../lib/github/pulls/pr-draft-state.mjs');
      await ensurePullRequestStaysDraftAfterFailure({ owner, repo, prNumber, $, log, formatAligned, reason: toolFailureMessage, reportError });
    }
    if (sessionId && !subscriptionInfo) await showResumeCommand(sessionId, tempDir, claudePath, argv.model, log, argv);
    // Preserve work before remote diagnostics; issue #2101 ended during log upload.
    let preservedWork = null;
    try {
      const { criticalErrorRecovery } = await import('../lib/config/config.mjs');
      if (criticalErrorRecovery.autoCommitUncommittedChanges || (limitReached && argv.tool === 'antigravity')) {
        const { commitUncommittedChangesOnCriticalError, preservationNote } = await import('../lib/git/critical-error-commit.mjs');
        // Issue #2161: a lost subscription may not return soon, so this emergency commit is what saves hours of work — name it as such.
        preservedWork = await commitUncommittedChangesOnCriticalError({ tempDir, branchName, $, log, reason: subscriptionInfo ? formatSubscriptionErrorSummary(subscriptionInfo, { tool: toolForFailure }) : toolFailureMessage });
        global.failurePreservationNote = preservationNote(preservedWork);
      }
    } catch (preserveError) {
      await log(`  ⚠️  Could not auto-commit before failure exit: ${preserveError.message}`, { verbose: true });
    }
    // Issue #2161: printed after the emergency commit so the block can state
    // whether the work was preserved. This is the message the operator reads.
    if (subscriptionInfo) {
      const reportLines = formatSubscriptionErrorReport(subscriptionInfo, {
        tool: toolForFailure,
        sessionId: resumableAccessSessionId || sessionId,
        tempDir,
        branchName,
        committed: preservedWork && !preservedWork.unpushedCommits?.length && !preservedWork.unverifiedHead ? preservedWork.committed : null,
        preservedTarget: preservedWork?.target || null,
        resumeCommand: accessResumeCommand,
      });
      for (const line of reportLines) await log(line, { level: 'error' });
    }
    // Attach failure logs before exiting (Issues #1212, #1462: fall back to issue if no PR)
    const hasPR = global.createdPR && global.createdPR.number;
    const hasIssue = global.issueNumber;
    const logTargetType = hasPR ? 'pr' : hasIssue ? 'issue' : null;
    const logTargetNumber = hasPR ? global.createdPR.number : hasIssue ? global.issueNumber : null;
    const logTargetLabel = hasPR ? 'Pull Request' : `original issue #${logTargetNumber}`;
    const { monitorOwnsInterruption } = await import('../lib/cli/solve/memory-interruption.mjs');
    const monitored = logTargetType === 'pr' && !subscriptionInfo && monitorOwnsInterruption(toolResult);
    if (monitored) await log('⚠️ Tool interrupted with fresh cgroup OOM evidence. The session monitor owns the attempt log and recovery outcome.');
    if (!monitored && shouldAttachLogs && logTargetType && logTargetNumber) {
      await log(`\n📄 Attaching failure logs to ${logTargetLabel}...`);
      try {
        // Build Claude CLI resume command
        const tool = argv.tool || 'claude';
        const resumeCommand = subscriptionInfo ? accessResumeCommand : sessionId ? (tool === 'claude' ? buildClaudeResumeCommand({ tempDir, sessionId, model: argv.model }) : buildSolveResumeCommand({ issueUrl, sessionId, tool, model: argv.model, fallbackModel: argv.fallbackModel, tempDir, extraArgs: argv._solveResumeExtraArgs })) : null;
        const logUploadSuccess = await attachLogToGitHub({
          logFile: getLogFile(),
          targetType: logTargetType,
          targetNumber: logTargetNumber,
          owner,
          repo,
          $,
          log,
          sanitizeLogContent,
          // For usage limit, use a dedicated comment format to make it clear and actionable
          isUsageLimit: !!limitReached,
          leadingSection: limitReached ? global.failurePreservationNote : null,
          limitResetTime: limitReached ? toolResult.limitResetTime : null,
          toolName: getToolDisplayName(argv.tool),
          resumeCommand,
          // Used for log publication metadata and usage-limit comments.
          sessionId,
          // If not a usage limit case, fall back to generic failure format
          // Issue #2161: the PR/issue comment gets the diagnosis + the remediation
          // steps too — whoever finds the run in the morning reads that, not the log.
          errorMessage: limitReached ? undefined : [subscriptionInfo ? formatSubscriptionErrorSummary(subscriptionInfo, { tool: toolForFailure }) : toolFailureMessage, global.failurePreservationNote].filter(Boolean).join('\n\n'), // Issue #4079: name the recovery branch
          failureActionSection,
          argv,
          requestedModel: argv.originalModel || argv.model,
          tool: argv.tool || 'claude',
          resultModelUsage, // Issue #1454: accurate multi-model display
        });
        if (logUploadSuccess) {
          markFailureNotificationPosted(logTargetType);
          await log(`  📎 Failure logs posted to ${logTargetLabel}`);
        } else {
          // Issue #1212: Always show log upload failures (not just verbose)
          await log('  ⚠️  Failed to upload failure logs');
        }
      } catch (uploadError) {
        // Issue #1212: Always show log upload errors (not just verbose)
        await log(`  ⚠️  Error uploading failure logs: ${uploadError.message}`);
      }
    }
    // Issue #2161: the exit message is what /hive and the session monitor see, so
    // it carries the marker rather than the generic tool-failure sentence.
    await safeExit(1, subscriptionInfo ? `${SUBSCRIPTION_BLOCKED_MARKER} — ${formatSubscriptionErrorSummary(subscriptionInfo, { tool: toolForFailure })}` : toolFailureMessage, { failureActionSection });
  }
  // Clean up .playwright-mcp/ to prevent browser artifacts from triggering auto-restart (Issue #1124)
  if (argv.playwrightMcpAutoCleanup !== false) {
    const playwrightMcpDir = path.join(tempDir, '.playwright-mcp');
    try {
      const playwrightMcpExists = await fs
        .stat(playwrightMcpDir)
        .then(() => true)
        .catch(() => false);
      if (playwrightMcpExists) {
        await fs.rm(playwrightMcpDir, { recursive: true, force: true });
        await log('🧹 Cleaned up .playwright-mcp/ folder (browser automation artifacts)', { verbose: true });
      }
    } catch (cleanupError) {
      // Non-critical error, just log and continue
      await log(`⚠️  Could not clean up .playwright-mcp/ folder: ${cleanupError.message}`, { verbose: true });
    }
  } else {
    await log('ℹ️  Playwright MCP auto-cleanup disabled via --no-playwright-mcp-auto-cleanup', { verbose: true });
  }
  // When limit is reached, force auto-commit of any uncommitted changes to preserve work. Issue #1834 (PR #1835 feedback): "on all critical errors we auto commit uncommitted changes by default." A failed/errored session is a critical error, so auto-commit (and push) to preserve any work the agent left on disk. On by default; disable via HIVE_MIND_AUTO_COMMIT_ON_CRITICAL_ERROR=false.
  const { criticalErrorRecovery } = await import('../lib/config/config.mjs');
  const criticalError = (success === false || errorDuringExecution === true) && !toolResult.restartWithFeedback;
  const shouldAutoCommit = argv['auto-commit-uncommitted-changes'] || limitReached || (criticalError && criticalErrorRecovery.autoCommitUncommittedChanges);
  const autoRestartEnabled = argv['autoRestartOnUncommittedChanges'] !== false;
  const useSharedAutoCommit = shouldAutoCommit && !argv['auto-commit-uncommitted-changes']; // Issue #4252: limit/failure auto-commits use the shared filtered helper (PR branch first), not the tool's unfiltered `git add -A`
  if (useSharedAutoCommit) {
    const { commitUncommittedChangesOnCriticalError, preservationNote } = await import('../lib/git/critical-error-commit.mjs');
    const saved = await commitUncommittedChangesOnCriticalError({ tempDir, branchName, $, log, reason: limitReached ? 'usage limit reached' : 'AI session failed' });
    const note = preservationNote(saved);
    if (note) {
      global.failurePreservationNote = note;
      await log(note, { level: saved.pushed ? 'info' : 'warning' });
    }
  }
  const shouldRestart = useSharedAutoCommit ? false : await checkForUncommittedChanges(tempDir, owner, repo, branchName, $, log, shouldAutoCommit, autoRestartEnabled);
  // Issue #1516: cleanupClaudeFile() moved to after completion signals (before endWorkSession) Show summary of session and log file
  await showSessionSummary(sessionId, limitReached, argv, issueUrl, tempDir, shouldAttachLogs, claudePath);
  // Issue #1571: Defense-in-depth guard — skip post-processing if auto-continue is handling it (prevents "Solution Draft Log" / "Ready to merge" comments before "Auto Resume")
  if (limitReached && (argv.autoResumeOnLimitReset || argv.autoRestartOnLimitReset) && global.limitResetTime) {
    exitHandler.setRunEndHook(null); // #2312: the run continues in the child process
    await safeExit(0, 'Auto-continue child process will handle post-processing');
  }
  await enforceRequestedBaseBranch();
  // Issue #2048: commit+push dev log BEFORE any PR readiness signal so its CI gates readiness (was last, breaking CI post-signal; PR #2046, docs/case-studies/issue-2048). Idempotent: trailing call is a no-op. prettier-ignore
  await finalizeDevelopmentLog();
  // Issue #1263 / #1728 / #2115: shared summary attachment and usage display.
  const { budgetStatsData: workingSessionBudgetStatsData = null } = await maybeAttachWorkingSessionSummary({
    argv,
    resultSummary,
    workStartTime,
    owner,
    repo,
    prNumber,
    issueNumber,
    success,
    pricingInfo,
    sessionUsage: { sessionId, tempDir, resultModelUsage, streamTokenUsage, subAgentCalls },
  });
  // Search for newly created pull requests and comments
  const verifyResult = await verifyResults(owner, repo, branchName, issueNumber, prNumber, prUrl, referenceTime, argv, shouldAttachLogs, shouldRestart, sessionId, tempDir, anthropicTotalCostUSD, publicPricingEstimate, pricingInfo, errorDuringExecution, sessionType, resultModelUsage, streamTokenUsage, subAgentCalls, workingSessionBudgetStatsData);
  verificationError = verifyResult?.verificationError;
  const logsAlreadyUploaded = verifyResult?.logUploadSuccess || false;
  // Issue #1162: Auto-restart when PR title/description still has placeholder content
  if (argv.autoRestartOnNonUpdatedPullRequestDescription && (verifyResult?.prTitleHasPlaceholder || verifyResult?.prBodyHasPlaceholder)) {
    const { buildPRNotUpdatedHint } = results;
    const hintLines = buildPRNotUpdatedHint(verifyResult.prTitleHasPlaceholder, verifyResult.prBodyHasPlaceholder);
    await log('');
    await log('🔄 AUTO-RESTART: PR title/description not updated by agent');
    hintLines.forEach(async line => await log(`   ${line}`));
    await log('   Restarting tool to give agent another chance to update...');
    await log('');
    // Import executeToolIteration for re-execution
    const { executeToolIteration } = await import('../lib/github/solve/restart-shared.mjs');
    // Re-execute tool with hint as feedback lines
    const restartResult = await executeToolIteration({
      issueUrl,
      owner,
      repo,
      issueNumber,
      prNumber,
      branchName,
      tempDir,
      workspaceTmpDir,
      mergeStateStatus,
      feedbackLines: hintLines,
      argv: {
        ...argv,
        // Disable auto-restart for this iteration to prevent infinite loops
        autoRestartOnNonUpdatedPullRequestDescription: false,
      },
    });
    // Update session data from restart
    applyRestartResult(restartResult);
    // Clean up CLAUDE.md/.gitkeep again after restart
    await cleanupClaudeFile(tempDir, branchName, null, argv);
    // Re-verify results after restart (without auto-restart flag to prevent recursion)
    const reVerifyResult = await verifyResults(owner, repo, branchName, issueNumber, prNumber, prUrl, referenceTime, { ...argv, autoRestartOnNonUpdatedPullRequestDescription: false }, shouldAttachLogs, false, sessionId, tempDir, anthropicTotalCostUSD, publicPricingEstimate, pricingInfo, errorDuringExecution, sessionType, resultModelUsage, streamTokenUsage, subAgentCalls);
    verificationError = reVerifyResult?.verificationError;
    if (reVerifyResult?.prTitleHasPlaceholder || reVerifyResult?.prBodyHasPlaceholder) {
      await log('⚠️  PR title/description still not updated after restart');
    }
  }
  // Post-solve restart loops (escalate #1885 first, then finalize #1383, then keep-working #1883); #2306: a non-null result means iterations ran
  const postSolveRestarts = [];
  const applyPostSolveRestart = result => applyRestartResult(postSolveRestarts.push(result) && result);
  applyPostSolveRestart(await runEscalation({ issueUrl, owner, repo, issueNumber, prNumber, branchName, tempDir, workspaceTmpDir, argv, cleanupClaudeFile, resultSummary }));
  applyPostSolveRestart(await runAutoEnsureRequirements({ issueUrl, owner, repo, issueNumber, prNumber, branchName, tempDir, argv, cleanupClaudeFile }));
  applyPostSolveRestart(await runKeepWorkingUntilDone({ issueUrl, owner, repo, issueNumber, prNumber, branchName, tempDir, workspaceTmpDir, argv, cleanupClaudeFile, resultSummary }));
  // Issue #2212: runs last on purpose — the earlier loops may still rewrite the pull
  // request description, so the closing references are verified against its final state.
  applyPostSolveRestart(await runEnsureAllSubIssuesAddressed({ issueUrl, owner, repo, issueNumber, prNumber, branchName, tempDir, workspaceTmpDir, argv, cleanupClaudeFile }));
  // Issue #2406: bounded completion restarts until the requirements report satisfies the merge guard; only with the experimental --requirements-report (#3469).
  const { runIssueCompletionUntilVerified } = await import('../lib/cli/solve/issue-completion.mjs');
  applyPostSolveRestart(await runIssueCompletionUntilVerified({ issueUrl, owner, repo, issueNumber, prNumber, branchName, tempDir, workspaceTmpDir, argv, cleanupClaudeFile }, { logger: log }));
  await attachLogAfterPostSolveRestarts({ restartIterationsRan: postSolveRestarts.filter(Boolean).length, shouldAttachLogs, prNumber, owner, repo, $, log, sanitizeLogContent, getLogFile, attachLogToGitHub, argv, sessionId, tempDir, anthropicTotalCostUSD, resultModelUsage });
  // Start watch mode if enabled OR if we need to handle uncommitted changes
  if (argv.verbose) {
    await log('');
    await log('🔍 Auto-restart debug:', { verbose: true });
    await log(`   argv.watch (user flag): ${argv.watch}`, { verbose: true });
    await log(`   shouldRestart (auto-detected): ${shouldRestart}`, { verbose: true });
    await log(`   temporaryWatch (will be enabled): ${shouldRestart && !argv.watch}`, { verbose: true });
    await log(`   prNumber: ${prNumber || 'null'}`, { verbose: true });
    await log(`   prBranch: ${prBranch || 'null'}`, { verbose: true });
    await log(`   branchName: ${branchName}`, { verbose: true });
    await log(`   isContinueMode: ${isContinueMode}`, { verbose: true });
  }
  // If uncommitted changes detected and auto-commit is disabled, enter temporary watch mode
  const temporaryWatchMode = shouldRestart && !argv.watch;
  if (temporaryWatchMode) {
    await log('');
    await log('🔄 AUTO-RESTART: Uncommitted changes detected');
    await log('   Starting temporary monitoring cycle (NOT --watch mode)');
    await log('   The tool will run once more to commit or discard the changes');
    await log('   Will exit automatically after changes are committed or discarded');
    await log('');
  }
  const watchResult = await startWatchMode({
    issueUrl,
    owner,
    repo,
    issueNumber,
    prNumber,
    prBranch,
    branchName,
    tempDir,
    initialSessionId: sessionId,
    initialResultModelUsage: resultModelUsage,
    argv: {
      ...argv,
      watch: argv.watch || shouldRestart, // Enable watch if uncommitted changes
      temporaryWatch: temporaryWatchMode, // Flag to indicate temporary watch mode
    },
  });
  if (watchResult?.latestSessionId) ({ sessionId, anthropicTotalCostUSD } = await results.getRestartSessionData(watchResult, 'watch mode', argv.verbose));
  refreshAntigravityUsage();
  const { watchStopped } = await import('../lib/automation/auto-restart-exhaustion.mjs');
  const stopped = watchStopped(watchResult);
  if (stopped) {
    verificationError ||= watchResult?.reason || 'watch_stopped';
    autoMergeResult = { success: false, reason: verificationError };
    if (prNumber) {
      const { ensurePullRequestStaysDraftAfterFailure } = await import('../lib/github/pulls/pr-draft-state.mjs');
      await ensurePullRequestStaysDraftAfterFailure({ owner, repo, prNumber, $, log, formatAligned, reason: verificationError, reportError });
    }
  } else await enforceRequestedBaseBranch();
  // Track whether logs were successfully attached (used by endWorkSession)
  let logsAttached = false;
  // After watch mode completes (either user watch or temporary) Push any committed changes if this was a temporary watch mode
  if (temporaryWatchMode || stopped) {
    if (!stopped) {
      await log('');
      await log(`📤 Pushing committed changes to ${hosting.displayName}...`);
      await log('');
      try {
        const pushResult = await $({ cwd: tempDir })`git push origin ${branchName} 2>&1`;
        if (pushResult.code === 0) {
          await log('✅ Changes pushed successfully to remote branch');
          await log(`   Branch: ${branchName}`);
          await log('');
        } else {
          const errorMsg = commandOutput(pushResult) || 'Unknown error';
          await log('⚠️  Push failed:', { level: 'error' });
          await log(`   ${errorMsg.trim()}`, { level: 'error' });
          await log('   Please push manually:', { level: 'error' });
          await log(`   cd ${tempDir} && git push origin ${branchName}`, { level: 'error' });
        }
      } catch (error) {
        await log('⚠️  Push failed:', { level: 'error' });
        await log(`   ${cleanErrorMessage(error)}`, { level: 'error' });
        await log('   Please push manually:', { level: 'error' });
        await log(`   cd ${tempDir} && git push origin ${branchName}`, { level: 'error' });
      }
      await verifyPullRequestIssueLinkAfterAutoRestart({ prNumber, issueNumber, owner, repo, argv, cleanErrorMessage });
    }
    // Attach updated logs to PR after auto-restart completes Issue #1154: Skip if logs were already uploaded by verifyResults() to prevent duplicates Issue #1290: Always upload if auto-restart ran but last iteration's logs weren't uploaded   This ensures final logs are uploaded even when the last iteration failed
    const autoRestartRanButNotUploaded = watchResult?.autoRestartIterationsRan && !watchResult?.lastIterationLogUploaded;
    if (shouldAttachLogs && prNumber && (stopped || !logsAlreadyUploaded || autoRestartRanButNotUploaded)) {
      await log('📎 Uploading working session logs to Pull Request...');
      try {
        const logUploadSuccess = await attachLogToGitHub({
          logFile: getLogFile(),
          targetType: 'pr',
          targetNumber: prNumber,
          owner,
          repo,
          $,
          log,
          sanitizeLogContent,
          verbose: argv.verbose,
          sessionId,
          tempDir,
          anthropicTotalCostUSD,
          argv,
          requestedModel: argv.originalModel || argv.model,
          tool: argv.tool || 'claude',
          resultModelUsage, // Issue #1454: accurate multi-model display
        });
        if (logUploadSuccess) {
          await log('✅ Working session logs uploaded successfully');
          logsAttached = true;
        } else {
          await log('⚠️  Failed to upload working session logs', { level: 'warning' });
        }
      } catch (uploadError) {
        await log(`⚠️  Error uploading logs: ${uploadError.message}`, { level: 'warning' });
      }
    } else if (logsAlreadyUploaded && !autoRestartRanButNotUploaded) {
      await log('ℹ️  Logs already uploaded by verifyResults, skipping duplicate upload');
      logsAttached = true;
    }
  }
  // Issue #1516: Cleanup after all completion signals (it was before verifyResults, which
  // caused premature commits). Issue #2211: but strictly BEFORE the auto-merge watch loop.
  // It used to run after it, and `--auto-merge` therefore merged the placeholder into the
  // default branch and only then reverted it on a branch nobody would look at again:
  //
  //   19:20:07  Initial commit with task details   (.gitkeep touched)
  //   19:28:09  Merge pull request #3              (.gitkeep leaked into main)
  //   19:28:13  Revert "Initial commit with task details"  <- 4 seconds too late
  //
  // https://github.com/konard/audio-decomposer/pull/3, docs/case-studies/issue-2211.
  // Reverting first also lets the loop see the pull request as it really is: with the
  // placeholder gone, a pull request that implemented nothing has an empty diff and the
  // loop restarts the AI instead of merging an empty change.
  if (!stopped) await cleanupClaudeFile(tempDir, branchName, claudeCommitHash, argv);
  // Issue #2182: restore "ready for review" before the auto-merge watch starts.
  // A draft left by an auto-restart blocked every merge attempt until that watch stopped.
  if (prNumber && !stopped) {
    const { ensurePullRequestIsReady } = await import('../lib/github/pulls/pr-draft-state.mjs');
    await ensurePullRequestIsReady({ owner, repo, prNumber, $, log, formatAligned, reason: 'AI working session finished', reportError });
  }

  // Start auto-restart-until-mergeable mode if enabled This runs after the normal watch mode completes (if any) --auto-merge implies --auto-restart-until-mergeable
  if (!stopped && (argv.autoMerge || argv.autoRestartUntilMergeable)) {
    autoMergeResult = await startAutoRestartUntilMergeable({
      initialSessionId: sessionId,
      issueUrl,
      owner,
      repo,
      issueNumber,
      prNumber,
      prBranch,
      branchName,
      tempDir,
      argv,
    });
    if (autoMergeResult?.latestSessionId) ({ sessionId, anthropicTotalCostUSD } = await results.getRestartSessionData(autoMergeResult, 'auto-restart-until-mergeable mode', argv.verbose));
    refreshAntigravityUsage();
    // Issue #2395: a held-back merge is a failure too — publish the log that explains it.
    logsAttached = (await attachLogAfterAutoMergeBlocked({ autoMergeResult, shouldAttachLogs, prNumber, owner, repo, $, log, sanitizeLogContent, getLogFile, attachLogToGitHub, argv, sessionId, tempDir, anthropicTotalCostUSD, resultModelUsage })) || logsAttached;
  }
  // Issue #1952: Final --attach-logs safety net + logsAttached reconciliation. See lib/logging/attach-logs-guarantee.mjs.
  if (shouldAttachLogs && prNumber) {
    logsAttached = await attachFinalLogIfMissing({ shouldAttachLogs, prNumber, owner, repo, $, log, sanitizeLogContent, getLogFile, attachLogToGitHub, argv, sessionId, tempDir, anthropicTotalCostUSD, resultModelUsage });
    publicationIncomplete = !logsAttached;
  }
  await finalizeDevelopmentLog(); // Issue #1596/#2048: idempotent no-op on the success path (already committed before readiness signal); still preserves late/error work.
  await endWorkSession({ isContinueMode, prNumber, argv, log, formatAligned, $, logsAttached, autoMergeResult });
} catch (error) {
  if (cleanupContext.tempDir) await finalizeDevelopmentLog(); // Preserve failed/interrupted sessions too.
  // Issue #2182: a failed session is still a finished session. Restore every pull request
  // this process put into draft, otherwise the failure leaves it permanently unmergeable.
  try {
    if (!prepareOnly) await (await import('../lib/github/pulls/pr-draft-state.mjs')).restorePullRequestsLeftInDraft({ $, log, formatAligned, reason: 'working session failed', reportError });
  } catch (restoreError) {
    await log(`Warning: Could not restore pull request draft state: ${restoreError.message}`, { level: 'warning' });
  }
  // Don't report authentication errors to Sentry as they are user configuration issues
  if (!error.isAuthError) {
    reportError(error, {
      context: 'solve_main',
      operation: 'main_execution',
    });
  }
  await handleMainExecutionError({
    error,
    phase,
    cleanupContext, // #1845: enable auto-commit of uncommitted work before the failure exit
    log,
    cleanErrorMessage,
    absoluteLogPath,
    shouldAttachLogs,
    argv,
    global,
    owner,
    repo,
    getLogFile,
    attachLogToGitHub,
    sanitizeLogContent,
    $,
  });
} finally {
  const developmentLogIncomplete = finalizeDevelopmentLog.hasIncompletePublication();
  // Flush publication receipts acquired after the watch ended, before cleanup.
  if (!prepareOnly) await (await import('../recovery/terminal.mjs')).persistDecision(undefined, Date.now(), { publicationIncomplete, developmentLogIncomplete });
  await finalizeSolveProcess({ developmentLogIncomplete, publicationIncomplete, restoreDrafts: prepareOnly ? null : async () => (await import('../lib/github/pulls/pr-draft-state.mjs')).restoreDeliberateDraftsAtRunEnd({ $, log, formatAligned, reportError }), tempDir: cleanupContext.tempDir, argv, autoMergeResult, verificationError, limitReached, path, getLogFile, log, closeSentry, logActiveHandles, cleanupTempDirectory, safeExit });
}
