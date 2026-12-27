#!/usr/bin/env node
import { buildUrl } from '../lib/git-hosting/hosts.mjs';
import { loadTelegramConfiguration, moveTelegramSecretsOffArgv } from '../lib/telegram/private-configuration.mjs';
moveTelegramSecretsOffArgv();
import { normalizeRouting } from '../orchestrator/lib/options.mjs';
import { telegramRouting } from '../orchestrator/lib/telegram.mjs';

import { ensureUseM } from '../lib/runtime/modules/use-m-bootstrap.mjs';
import { maskToken, setupStdioLogInterceptor } from '../lib.mjs';

import { observeRootOutput } from '../lib/telegram/state/root-events.mjs';
let rootLogger;
setupStdioLogInterceptor({
  observe: chunk => {
    if (rootLogger) observeRootOutput(rootLogger, chunk);
  },
});
// Early exit for --version (issue #1318: avoid dotenvx MISSING_ENV_FILE warnings)
if (process.argv.includes('--version')) {
  const v = await import('../lib/version/index.mjs').then(m => m.getVersion()).catch(() => 'unknown');
  console.log(v);
  process.exit(v === 'unknown' ? 1 : 0);
}

if (typeof use === 'undefined') {
  await ensureUseM();
}
import { lino } from '../lib/config/lino.mjs';
const { loadLenvConfig } = await import('../lib/config/lenv-reader.mjs');
const { getLinoYargsFactory, getenv, hideBin } = await import('../lib/cli/arguments.mjs');

const dotenvxModule = await use('@dotenvx/dotenvx');
const dotenvx = dotenvxModule.default || dotenvxModule;
// Load .env/.lenv configuration (issue #1318)
dotenvx.config({ quiet: true, ignore: ['MISSING_ENV_FILE'] });
await loadLenvConfig({ override: true, quiet: true });

const yargs = getLinoYargsFactory();
const { createYargsConfig: createTelegramYargsConfig } = await import('../lib/telegram/config.mjs');
const { createYargsConfig: createSolveYargsConfig, detectMalformedFlags } = await import('../lib/cli/solve/config.mjs');
const { createYargsConfig: createHiveYargsConfig } = await import('../lib/cli/hive/config.mjs');
const { validateBranchInArgs } = await import('../lib/github/repositories/branch.mjs');
const { extractIsolationFromArgs, isValidPerCommandIsolation } = await import('../lib/telegram/isolation.mjs');
const { mergeArgsWithOverrides } = await import('../lib/cli/args-overrides.mjs'); // issue #2085
const { validateCommandOverrides } = await import('../lib/telegram/overrides-validation.mjs'); // issue #2198
// Configuration priority: token option > inline LINO > explicit file > .lenv > .env.
const config = await loadTelegramConfiguration({
  parse: () => createTelegramYargsConfig(yargs(normalizeRouting(hideBin(process.argv)))).parse(),
  loadConfiguration: configuration => loadLenvConfig({ configuration, override: true, quiet: true }),
});
const delegation = telegramRouting(config);
const BOT_TOKEN = config.token || getenv('TELEGRAM_BOT_TOKEN', '');
const VERBOSE = config.verbose || getenv('TELEGRAM_BOT_VERBOSE', 'false') === 'true';
const AUTO_WATCH_MESSAGE = config.autoStartScreenWatchMessage === true;
const SHOW_LIMITS_ENABLED = config.showLimits === true;
const SOLVE_RESPECT_BLOCKERS = config.solveRespectBlockers === true; // #4069: experimental, off by default
const BATCH_RESPECT_BLOCKERS = config.batchRespectBlockers !== false; // #4069: on by default
// Issues #3354 to #3359: the merge queue, the merged-PR sweeper and solve children follow these switches.
const { applyIssueClosingEnvironment } = await import('../lib/github/issues/post-merge-issue-closing.mjs');
const { startMergedPullRequestSweeper, sweepScope } = await import('../lib/github/pulls/merged-pr-sweeper.mjs');
applyIssueClosingEnvironment(config);
if (config.stateDir) process.env.HIVE_MIND_STATE_DIR = config.stateDir; // #4143
// The operator commands only touch the state directory, so no token is needed.
if (config.status || config.drain || config.resumeIntake || config.waitForIdle || config.stateMigrate !== undefined) {
  const { runInstanceStateCommand } = await import('../lib/telegram/state/instance-status.mjs');
  const code = await runInstanceStateCommand(config).catch(error => {
    console.error(`[bot-state] ${error.message}`);
    return 1;
  });
  await new Promise(resolve => process.stdout.write('', resolve));
  process.exit(code);
}
if (!BOT_TOKEN) {
  console.error('Error: TELEGRAM_BOT_TOKEN not set. Use --configuration-file or TELEGRAM_BOT_TOKEN env var.');
  process.exit(1);
}

// Root configuration must pass the same audited-surface policy as its workers.
// Parser-only dry runs do not inspect or mutate operator state.
if (!config.dryRun) {
  const { isAgentConfigAutoRepairEnabled, runAgentConfigAudit } = await import('../lib/agents/config/audit.mjs');
  await runAgentConfigAudit({ env: process.env, autoRepair: isAgentConfigAutoRepairEnabled(), requireClean: true, log: async message => console.log(message), verbose: VERBOSE });
  const { rememberInstalledCodexStock } = await import('../lib/agents/cli/agentic-cli-updater.mjs');
  await rememberInstalledCodexStock();
}

// Resolve final config values (CLI option > environment variable)
const resolvedAllowedChats = config.allowedChats || getenv('TELEGRAM_ALLOWED_CHATS', '');
const allowedChats = resolvedAllowedChats ? lino.parseNumericIds(resolvedAllowedChats) : null;
// Parse allowed topics (chatId:topicId pairs in Links Notation)
const resolvedAllowedTopics = config.allowedTopics || getenv('TELEGRAM_ALLOWED_TOPICS', '');
const allowedTopics = resolvedAllowedTopics ? lino.parseLinks(resolvedAllowedTopics) : null;
const telegramPeerBots = lino.parseLinks(config.peerBots);
const resolvedSolveOverrides = config.solveOverrides || getenv('TELEGRAM_SOLVE_OVERRIDES', '');
const solveOverrides = resolvedSolveOverrides
  ? lino
      .parseStringValues(resolvedSolveOverrides)
      .map(l => l.trim())
      .filter(l => l)
  : [];
const resolvedHiveOverrides = config.hiveOverrides || getenv('TELEGRAM_HIVE_OVERRIDES', '');
const hiveOverrides = resolvedHiveOverrides
  ? lino
      .parseStringValues(resolvedHiveOverrides)
      .map(l => l.trim())
      .filter(l => l)
  : [];
const solveEnabled = config.solve;
const hiveEnabled = config.hive;
const taskEnabled = config.task;
const fixEnabled = config.fix;
const organizeEnabled = config.organize;
const authEnabled = config.auth;
// Isolation mode (experimental): uses `$` from start-command with specified backend
const ISOLATION_BACKEND = (config.isolation || getenv('TELEGRAM_ISOLATION', '')).trim().toLowerCase();
const { initializeTelegramContainerResourceLimits, initializeTelegramDockerCpuPenalty } = await import('../lib/telegram/container-resource-limits.mjs');
const CONTAINER_RESOURCE_LIMITS = initializeTelegramContainerResourceLimits(config, ISOLATION_BACKEND);
const CONTAINER_CPU_PENALTY = initializeTelegramDockerCpuPenalty(config, ISOLATION_BACKEND);
let isolationRunner = null;
if (ISOLATION_BACKEND) {
  if (!['screen', 'tmux', 'docker'].includes(ISOLATION_BACKEND)) {
    console.error(`Error: Invalid --isolation value '${ISOLATION_BACKEND}'. Must be: screen, tmux, or docker`);
    process.exit(1);
  }
  console.log(`🔒 Isolation mode enabled: ${ISOLATION_BACKEND} (experimental)`);
  // Dry-run mode validates configuration and exits before any command can be
  // executed, so avoid loading start-command/command-stream and their optional
  // native dependencies on parser-only runs.
  if (!config.dryRun) {
    isolationRunner = await import('../lib/docker/isolation/index.mjs');
  }
  // For docker isolation, run a startup preflight so a missing/un-passed-through
  // image surfaces as a loud, actionable warning instead of a surprise multi-GB
  // pull on the first isolated task (issues #1914, #1879). Never throws.
  if (!config.dryRun && ISOLATION_BACKEND === 'docker' && typeof isolationRunner.preflightDockerIsolation === 'function') {
    try {
      await isolationRunner.preflightDockerIsolation({ verbose: VERBOSE });
    } catch (preflightError) {
      console.error(`⚠️ Docker isolation preflight failed (continuing): ${preflightError?.message || preflightError}`);
    }
    // A docker-isolated child inherits the host git identity only through the
    // mounted ~/.gitconfig. Ensure the host has one (deriving it from the authed
    // gh account when missing) so isolated `solve` does not fail with "Git
    // identity not configured". Never throws. See issue #1939.
    if (typeof isolationRunner.ensureHostGitIdentityForIsolation === 'function') {
      try {
        await isolationRunner.ensureHostGitIdentityForIsolation({});
      } catch (gitIdentityError) {
        console.error(`⚠️ Docker isolation git-identity preflight failed (continuing): ${gitIdentityError?.message || gitIdentityError}`);
      }
    }
  }
}

// Validate solve/hive overrides early, using each command's own yargs config, so
// a bad flag is rejected at startup instead of when the first session spawns
// (issue #1209). The shared implementation lives in
// lib/telegram/overrides-validation.mjs (issue #2198).
for (const { enabled, label, flag, overrides, createYargsConfig, dummyUrl } of [
  { enabled: solveEnabled, label: 'Solve', flag: 'solve-overrides', overrides: solveOverrides, createYargsConfig: createSolveYargsConfig, dummyUrl: 'https://github.com/test/test/issues/1' },
  { enabled: hiveEnabled, label: 'Hive', flag: 'hive-overrides', overrides: hiveOverrides, createYargsConfig: createHiveYargsConfig, dummyUrl: 'https://github.com/test/test' },
]) {
  if (!enabled || overrides.length === 0) continue;

  console.log(`Validating ${label.toLowerCase()} overrides...`);
  // eslint-disable-next-line no-await-in-loop -- startup validation and owner DMs run one chat at a time; neither is on the update path
  const result = await validateCommandOverrides({ overrides, createYargsConfig, yargs, dummyUrl });
  if (result.ok) {
    console.log(`✅ ${label} overrides validated successfully`);
    continue;
  }

  console.error(`❌ Invalid ${flag}: ${result.message}`);
  console.error(`   Overrides: ${overrides.join(' ')}`);
  process.exit(1);
}

// Handle dry-run mode - exit after validation WITHOUT loading heavy dependencies
// This significantly speeds up dry-run mode by skipping telegraf loading (~3-8 seconds)
// See issue #801 for details
if (config.dryRun) {
  console.log('\n✅ Dry-run mode: All validations passed successfully!');
  console.log('\nConfiguration summary:');
  console.log('  Token:', BOT_TOKEN ? maskToken(BOT_TOKEN) : 'not set');
  if (allowedChats && allowedChats.length > 0) {
    console.log('  Allowed chats:', lino.format(allowedChats));
  } else {
    console.log('  Allowed chats: All (no restrictions)');
  }
  if (allowedTopics && allowedTopics.length > 0) {
    console.log('  Allowed topics:', lino.formatLinks(allowedTopics));
  }
  console.log('  Commands enabled:', { solve: solveEnabled, hive: hiveEnabled, task: taskEnabled, fix: fixEnabled, organize: organizeEnabled, auth: authEnabled });
  if (solveOverrides.length > 0) {
    console.log('  Solve overrides:', lino.format(solveOverrides));
  }
  if (hiveOverrides.length > 0) {
    console.log('  Hive overrides:', lino.format(hiveOverrides));
  }
  console.log('\n🎉 Bot configuration is valid. Exiting without starting the bot.');
  process.exit(0);
}
// === HEAVY DEPENDENCIES LOADED BELOW (skipped in dry-run mode) ===
// These imports are after dry-run check to speed up config validation. Telegraf can take 3-8s to load on cold start (issue #801).

const { buildUserMention } = await import('../lib/telegram/buildUserMention.mjs');
const { reportError, initializeSentry, addBreadcrumb } = await import('../lib/telemetry/sentry.mjs');
const { parseGitHubUrl, validateGitHubEntityExistence } = await import('../lib/github/index.mjs');
const { buildModelOptionDescription } = await import('../models/index.mjs');
const { getCommandTool, injectLanguageIfMissing, validateRuntimeModelInArgs } = await import('../lib/telegram/messages/telegram-command-args.mjs');
const { resolveIsolation, createIsolationAwareQueueCallback } = await import('../lib/telegram/isolation.mjs');
const limitsLib = await import('../lib/limits/index.mjs');
const { getAllCachedLimits } = limitsLib;
const { formatTelegramLimitsMessage } = await import('../lib/telegram/commands/telegram-limits-command.mjs');
const { handleShowLimitsFlag, captureStartSnapshotAndAppend } = await import('../lib/telegram/show-limits.mjs'); // #594
const { getVersionInfo, formatVersionMessage } = await import('../lib/version/info.mjs');
const { getVersion } = await import('../lib/version/index.mjs');
const { escapeMarkdown, escapeMarkdownKeepingCodeSpans, escapeMarkdownV2, cleanNonPrintableChars } = await import('../lib/telegram/messages/telegram-markdown.mjs');
const { revealHiddenCharacters } = await import('../lib/github/urls/url-recovery.mjs'); // #2194

const { getSolveQueue, createQueueExecuteCallback } = await import('../lib/telegram/solve/queue.mjs');
const { AFTER_COMMAND_NAMES, getDependencyCommandMode, isAwaitedTaskUrl, parseDependencyCommand, planSolveLaunchWait, resolveDependencyLaunch } = await import('../lib/telegram/messages/telegram-after-command.mjs'); // #4069
const { createDefaultRelationsFetcher, extractRespectBlockersFlag, planBlockerWait, prepareBatchBlockers } = await import('../lib/telegram/solve/blockers.mjs'); // #4069
const fetchIssueRelations = createDefaultRelationsFetcher({ log: async line => VERBOSE && console.log(`[VERBOSE] ${line}`) });
const { applySolveToolAlias, getFirstParsedPositionalArg, getSolveCommandNameFromText, getSolveToolAliasFromText, moveArgumentToFront, parseArgsWithYargs, parseCommandArgs, SOLVE_COMMAND_NAMES } = await import('../lib/telegram/solve/command.mjs');
const { preflightRepositoryTarget, redirectRepositoryArgsToSingleIssue } = await import('../lib/telegram/solve/repository-preflight.mjs');
const { repositoryModeSelectionFromArgv } = await import('../lib/github/repositories/repository-mode.mjs');
const { validateTelegramGitHubUrl } = await import('../lib/telegram/url-validation.mjs');
const { describeInvalidBatchLink, planSolveTargets, runSolveBatch, SOLVE_REJECT_SCOPE } = await import('../lib/telegram/solve/batch.mjs'); // #4067
const { executeStartScreen: executeStartScreenCommand, buildExecuteAndUpdateMessage } = await import('../lib/telegram/messages/telegram-command-execution.mjs');
const chatStopModule = await import('../lib/telegram/commands/telegram-start-stop-command.mjs');
const { DEFAULT_STOP_REASON } = chatStopModule;
// Issue #4143: publish tasks and intake into the durable state; a draining instance rejects new tasks in every chat.
const instanceState = config.dryRun ? null : (await import('../lib/telegram/state/instance-state.mjs')).createBotInstanceState({ verbose: VERBOSE, version: await getVersion().catch(() => null) });
const { isChatStopped, getChatStopInfo, getStoppedChatRejectMessage } = instanceState ? instanceState.wrapChatStop(chatStopModule) : chatStopModule;
const { isOldMessage: _isOldMessage, isGroupChat: _isGroupChat, isChatAuthorized: _isChatAuthorized, isForwarded: _isForwarded, isForwardedOrReply: _isForwardedOrReply, extractCommandFromText, mentionsGitHubHost } = await import('../lib/telegram/messages/telegram-message-filters.mjs');
const { safeEditMessageText, safeReply, safeSendMessage } = await import('../lib/telegram/messages/telegram-safe-reply.mjs');
const { createUpdateErrorHandler } = await import('../lib/telegram/update-error.mjs');
const { createKeyClaims, createSerialLane, detachHandler, getBackgroundTaskStats } = await import('../lib/telegram/background-task.mjs');
const { DEFAULT_HANDLER_WARN_THRESHOLD_MS, installHandlerWatchdog } = await import('../lib/telegram/messages/telegram-handler-watchdog.mjs');
const TELEGRAM_HANDLER_TIMEOUT_MS = 60_000;
const { installTelegramContextSafety } = await import('../lib/telegram/messages/telegram-context-safety.mjs');
const { installTelegramCommandRouting, TELEGRAM_ROUTING_UPDATES } = await import('../lib/telegram/messages/telegram-command-routing.mjs');
const { registerTerminalWatchCommand, startAutoTerminalWatchForSession } = await import('../lib/telegram/commands/telegram-terminal-watch-command.mjs');
const { launchBotWithRetry, logPollingStartupDiagnostics } = await import('../lib/telegram/bot-launcher.mjs');
const { monitoringBusy, addSessionCompletionListener, trackSession, untrackSession, startSessionMonitoring, hasActiveSessionForUrlAsync, findStoppableSessionByUrl, findTrackedSessionByIdentifier, stopTrackedDockerSession, setSessionStore, setSessionLogger, resumeTrackedSessions, getActiveSessionCount, getActiveSessions } = await import('../lib/sessions/monitor/index.mjs');
const { createBotLogger } = await import('../lib/telegram/state/logger.mjs');
const { createSessionStore, resolveBotStateDir } = await import('../lib/sessions/store.mjs');
const { createHeartbeat, resumeSessionsOnLaunch, createShutdownHandler } = await import('../lib/telegram/state/lifecycle.mjs');
const { formatExecutingWorkSessionMessage, formatStartingWorkSessionMessage } = await import('../lib/logging/work-session-formatting.mjs');
const { buildTelegramHelpMessage, buildTelegramInfoBlock, buildSolveQueuedMessage, buildSolveWaitingForTasksMessage } = await import('../lib/telegram/messages/telegram-ui-messages.mjs');
const { startFormalAiMaintenance } = await import('../lib/formal-ai/maintenance.mjs');
const { startRouterMaintenance } = await import('../lib/router/maintenance.mjs');
// Initialize Sentry for error tracking
await initializeSentry({
  debug: VERBOSE,
  environment: process.env.NODE_ENV || 'production',
});

// Initialize i18n: pre-load every supported locale so per-user translations
// can resolve synchronously from the cache when handling Telegram updates.
const { initI18n, t, preloadAllLocales, resolveLocaleFromTelegramCtx } = await import('../lib/i18n/i18n.mjs');
await initI18n();
await preloadAllLocales();
const telegrafModule = await use('telegraf');
const { Telegraf } = telegrafModule;
// Handlers return quickly: slow command work runs in the background (see
// lib/telegram/background-task.mjs). The timeout only stops one stuck update
// from holding the polling loop; the handler itself keeps running.
const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: TELEGRAM_HANDLER_TIMEOUT_MS });
const handlerWatchdog = installHandlerWatchdog(bot, { thresholdMs: DEFAULT_HANDLER_WARN_THRESHOLD_MS });
const handleUpdateError = createUpdateErrorHandler({ verbose: VERBOSE, reportError, resolveLocale: resolveLocaleFromTelegramCtx });
const detach = (handler, options = {}) => detachHandler(handler, { onError: handleUpdateError, ...options });
const mergeLane = createSerialLane(); // /merge and /accept_invites expect one invocation at a time
const inviteLane = createSerialLane();
const modelsLane = createSerialLane(); // /models may update the agentic CLIs; two updates must not overlap
const authLane = createSerialLane(); // /auth runs one login or status command at a time
const launchingUrls = createKeyClaims(); // /solve URLs between the duplicate check and the tracked launch
// Issue #2166: Telegraf hands every update a *new* `Telegram` client, so
// instrumenting `bot.telegram` alone leaves `ctx.reply()` unprotected. Install
// on the bot client (for background sends) and on each per-update context.
installTelegramContextSafety(bot, { verbose: VERBOSE });
// Track bot startup time (Unix seconds to match Telegram's message.date format)
const supervised = process.connected && process.env.HIVE_CONTROLLER_PROTOCOL === '1';
const launchedAtMs = Date.now();
const BOT_START_TIME = Math.floor(launchedAtMs / 1000);
let lastPoll = null;
const startIntake = config.dryRun
  ? null
  : await (
      await import('../lib/telegram/state/intake.mjs')
    ).installIntake(bot, {
      onPoll: () => {
        lastPoll = Date.now();
      },
      dir: resolveBotStateDir(),
      startedAt: BOT_START_TIME,
      allowed: isTopicAuthorized,
      logReceipt: (bot, update) => botLogger.event('intake_received', { bot, update }),
    });
const discoverTelegramPeers = installTelegramCommandRouting(bot, { stateDir: resolveBotStateDir(), configuredPeers: telegramPeerBots, verbose: VERBOSE, identity: { getVersion, startedAt: BOT_START_TIME }, onError: handleUpdateError });

// Issue #1927: durable, timestamped bot log + durable session store. The logger
// preserves the previous run's log under a timestamped backup (never overwriting
// it) so the moment of a total failure stays discoverable, and every line is
// timestamped. The session store mirrors the in-memory session registry to disk
// so a restart can resume monitoring detached sessions that were still running.
const bootId = globalThis.crypto.randomUUID();
const botLogger = createBotLogger({ verbose: VERBOSE, bootId });
if (!config.dryRun) {
  rootLogger = createBotLogger({ baseName: 'root', mirrorConsole: false, bootId });
  rootLogger.event('bot_starting', { pid: process.pid });
}
const sessionStore = createSessionStore({ verbose: VERBOSE, logger: botLogger });
setSessionLogger(botLogger);
setSessionStore(sessionStore);
botLogger.event('bot_starting', { pid: process.pid, ppid: process.ppid, botStartTime: BOT_START_TIME, startTimeIso: new Date(BOT_START_TIME * 1000).toISOString(), logFile: botLogger.filePath, sessionSnapshot: sessionStore.snapshotPath });

// Wrapper functions binding filter logic to bot state (actual logic in lib/telegram/messages/telegram-message-filters.mjs, issue #1207)
function isChatAuthorized(chatId) {
  return _isChatAuthorized(chatId, allowedChats);
}
// Topic-level authorization (issue #1100): chat-level auth overrides topic-level
function isTopicAuthorized(ctx) {
  if (isChatAuthorized(ctx.chat?.id)) return true;
  if (!allowedTopics || allowedTopics.length === 0) return false;
  const chatId = ctx.chat?.id;
  const topicId = ctx.message?.message_thread_id;
  return allowedTopics.some(pair => pair.source === chatId && pair.target === topicId);
}
function buildAuthErrorMessage(ctx) {
  const chatId = ctx.chat?.id;
  const topicId = ctx.message?.message_thread_id;
  let msg = `❌ This chat (ID: ${chatId})`;
  if (topicId) msg += ` and topic (ID: ${topicId})`;
  return msg + ' is not authorized.\n\nUse /help to see your chat and topic IDs.';
}

function isOldMessage(ctx) {
  if (ctx.intake?.replay) return false;
  return _isOldMessage(ctx, BOT_START_TIME, { verbose: VERBOSE });
}
async function executeStartScreen(command, args) {
  return executeStartScreenCommand(command, args, { verbose: VERBOSE });
}

function isForwardedOrReply(ctx) {
  return _isForwardedOrReply(ctx, { verbose: VERBOSE });
}
// Forwarded-only check (issue #1922). Commands that support the reply feature
// (e.g. /task, /solve) must still reject forwarded commands without rejecting
// genuine user replies, so they use this instead of isForwardedOrReply.
function isForwarded(ctx) {
  return _isForwarded(ctx, { verbose: VERBOSE });
}

/** Validate GitHub URL for Telegram bot commands. Returns { valid, error?, parsed?, normalizedUrl? } */
async function getCommandUrlArg(args, createYargsConfig, positionalNames) {
  const parsedUrl = createYargsConfig ? await getFirstParsedPositionalArg(args, yargs, createYargsConfig, positionalNames) : null;
  if (parsedUrl) return parsedUrl;
  return args.find(arg => mentionsGitHubHost(cleanNonPrintableChars(arg))) || (args[0] && !args[0].startsWith('-') ? args[0] : null);
}
async function validateGitHubUrl(args, options = {}) {
  const { allowedTypes = ['issue', 'pull'], commandName = 'solve', createYargsConfig = null, positionalNames = [], locale = null } = options;
  const rawUrl = await getCommandUrlArg(args, createYargsConfig, positionalNames);
  return validateTelegramGitHubUrl(rawUrl, { allowedTypes, commandName, locale });
}

const recordLaunchFailure = failure => getSolveQueue({ verbose: VERBOSE }).recordLaunchFailure(failure);
const launchAbortController = new AbortController();
const executeWorkSession = buildExecuteAndUpdateMessage({ signal: launchAbortController.signal, resolveIsolation, ISOLATION_BACKEND, isolationRunner, CONTAINER_RESOURCE_LIMITS, VERBOSE, executeStartScreen, trackSession, untrackSession, recordLaunchFailure, AUTO_WATCH_MESSAGE, startAutoTerminalWatchForSession, bot, formatExecutingWorkSessionMessage, formatStartingWorkSessionMessage });
let otherDirectLaunches = 0;
async function executeAndUpdateMessage(ctx, startingMessage, command, ...args) {
  if (instanceState?.isIntakePaused()) {
    await safeEditMessageText(ctx.telegram, startingMessage.chat.id, startingMessage.message_id, undefined, getStoppedChatRejectMessage(ctx.chat.id, `/${command}`));
    return;
  }
  otherDirectLaunches++;
  try {
    return await executeWorkSession(ctx, startingMessage, command, ...args);
  } finally {
    otherDirectLaunches--;
  }
}
bot.command('help', async ctx => {
  VERBOSE && console.log('[VERBOSE] /help command received');

  // Ignore messages sent before bot started
  if (isOldMessage(ctx)) {
    VERBOSE && console.log('[VERBOSE] /help ignored: old message');
    return;
  }
  // Ignore forwarded or reply messages
  if (isForwardedOrReply(ctx)) {
    VERBOSE && console.log('[VERBOSE] /help ignored: forwarded or reply');
    return;
  }

  const chatId = ctx.chat.id;
  const chatType = ctx.chat.type;
  const chatTitle = ctx.chat.title || 'Private Chat';
  const topicId = ctx.message?.message_thread_id; // Forum topic ID (issue #1100)
  const helpLocale = resolveLocaleFromTelegramCtx(ctx);
  const stopped = isChatStopped(chatId);
  const stopInfo = stopped ? getChatStopInfo(chatId) : null;
  const restrictedMode = Boolean(allowedChats || allowedTopics);
  const authorized = restrictedMode ? isTopicAuthorized(ctx) : null;
  const message = buildTelegramHelpMessage({
    locale: helpLocale,
    chatId,
    chatType,
    chatTitle,
    topicId,
    isStopped: stopped,
    stopInfo,
    stopReason: stopInfo?.reason || DEFAULT_STOP_REASON,
    solveEnabled,
    taskEnabled,
    fixEnabled,
    organizeEnabled,
    hiveEnabled,
    solveOverrides,
    hiveOverrides,
    showLimitsEnabled: SHOW_LIMITS_ENABLED,
    isolationBackend: ISOLATION_BACKEND,
    modelDescription: buildModelOptionDescription(),
    restrictedMode,
    authorized,
    allowTopicHint: topicId ? `TELEGRAM_ALLOWED_TOPICS="(${chatId} ${topicId})"` : '',
  });
  await safeReply(ctx, message, { fallbackLocale: helpLocale });
});

// Issue #3206: /limits and /version wait on usage APIs and CLI --version calls, so they run outside the update loop.
bot.command(
  'limits',
  detach(async function handleLimitsCommand(ctx) {
    VERBOSE && console.log('[VERBOSE] /limits command received');
    // Add breadcrumb for error tracking
    await addBreadcrumb({ category: 'telegram.command', message: '/limits command received', level: 'info', data: { chatId: ctx.chat?.id, chatType: ctx.chat?.type, userId: ctx.from?.id, username: ctx.from?.username } });

    // Ignore messages sent before bot started
    if (isOldMessage(ctx)) {
      VERBOSE && console.log('[VERBOSE] /limits ignored: old message');
      return;
    }
    // Ignore forwarded or reply messages
    if (isForwardedOrReply(ctx)) {
      VERBOSE && console.log('[VERBOSE] /limits ignored: forwarded or reply');
      return;
    }

    const userLocale = resolveLocaleFromTelegramCtx(ctx);
    if (!_isGroupChat(ctx)) {
      if (VERBOSE) {
        console.log('[VERBOSE] /limits ignored: not a group chat');
      }
      await ctx.reply(t('telegram.limits_only_in_groups', {}, { locale: userLocale }), { reply_to_message_id: ctx.message.message_id });
      return;
    }
    if (!isTopicAuthorized(ctx)) {
      if (VERBOSE) {
        console.log('[VERBOSE] /limits ignored: not authorized');
      }
      await ctx.reply(buildAuthErrorMessage(ctx), { reply_to_message_id: ctx.message.message_id });
      return;
    }

    // Send "fetching" message to indicate work is in progress
    const fetchingMessage = await ctx.reply(t('telegram.fetching_limits', {}, { locale: userLocale }), {
      reply_to_message_id: ctx.message.message_id,
    });

    // Get all limits using shared cache (3min for API, 2min for system)
    const message = delegation.remoteOnly ? await delegation.limits(userLocale) : await formatTelegramLimitsMessage(await getAllCachedLimits(VERBOSE), await delegation.view(getSolveQueue({ verbose: VERBOSE })), { locale: userLocale });
    await safeEditMessageText(ctx.telegram, fetchingMessage.chat.id, fetchingMessage.message_id, undefined, message, { parse_mode: 'Markdown', fallbackLocale: userLocale, verbose: VERBOSE });
  })
);
bot.command(
  'version',
  detach(async function handleVersionCommand(ctx) {
    VERBOSE && console.log('[VERBOSE] /version command received');
    await addBreadcrumb({
      category: 'telegram.command',
      message: '/version command received',
      level: 'info',
      data: { chatId: ctx.chat?.id, chatType: ctx.chat?.type, userId: ctx.from?.id, username: ctx.from?.username },
    });
    if (isOldMessage(ctx) || isForwardedOrReply(ctx)) return;
    const versionLocale = resolveLocaleFromTelegramCtx(ctx);
    if (!_isGroupChat(ctx)) return await ctx.reply(t('telegram.version_only_in_groups', {}, { locale: versionLocale }), { reply_to_message_id: ctx.message.message_id });
    if (!isTopicAuthorized(ctx)) return await ctx.reply(buildAuthErrorMessage(ctx), { reply_to_message_id: ctx.message.message_id });
    const fetchingMessage = await ctx.reply(t('telegram.gathering_version', {}, { locale: versionLocale }), {
      reply_to_message_id: ctx.message.message_id,
    });
    const result = await getVersionInfo(VERBOSE);
    if (!result.success) return await safeEditMessageText(ctx.telegram, fetchingMessage.chat.id, fetchingMessage.message_id, undefined, `❌ ${escapeMarkdownV2(result.error, { preserveCodeBlocks: true })}`, { parse_mode: 'MarkdownV2', fallbackLocale: versionLocale, verbose: VERBOSE });
    await safeEditMessageText(ctx.telegram, fetchingMessage.chat.id, fetchingMessage.message_id, undefined, t('telegram.version_information_title', {}, { locale: versionLocale }) + '\n\n' + formatVersionMessage(result.versions, { locale: versionLocale }), { parse_mode: 'Markdown', fallbackLocale: versionLocale, verbose: VERBOSE });
  })
);

const { registerLanguageCommand } = await import('../lib/telegram/commands/telegram-language-command.mjs');
registerLanguageCommand(bot, { VERBOSE, isOldMessage, isForwardedOrReply });
const { registerAcceptInvitesCommand } = await import('../lib/github/auth/telegram-accept-invitations.mjs');
// Issue #2166 (R7): every command module gets the same send helpers, so no
// command can drift back to a raw, unvalidated, unlogged `ctx.reply`.
const sharedCommandOpts = { VERBOSE, isOldMessage, isForwarded, isForwardedOrReply, isGroupChat: _isGroupChat, isChatAuthorized, isTopicAuthorized, buildAuthErrorMessage, addBreadcrumb, isChatStopped, getStoppedChatRejectMessage, safeReply, safeEditMessageText, detachHandler: detach };
registerAcceptInvitesCommand(bot, { ...sharedCommandOpts, detachHandler: handler => detach(handler, { lane: inviteLane }) });
const { registerMergeCommand } = await import('../lib/telegram/merge/command.mjs');
const { handleMergeCommand } = registerMergeCommand(bot, { ...sharedCommandOpts, delegation, detachHandler: handler => detach(handler, { lane: mergeLane }) });
const { registerSolveQueueCommand } = await import('../lib/telegram/solve/queue-command.mjs');
const { handleSolveQueueCommand } = registerSolveQueueCommand(bot, { ...sharedCommandOpts, controllerStats: () => ({ sessions: getActiveSessionCount(), handlers: handlerWatchdog.getStats().running, background: getBackgroundTaskStats().running }), getSolveQueue, delegation, safeReply, resolveLocale: resolveLocaleFromTelegramCtx });
// Issue #2202 (R5): /models lists the merged model catalogue per tool.
const { registerModelsCommand } = await import('../lib/telegram/commands/telegram-models-command.mjs');
const { handleModelsCommand } = registerModelsCommand(bot, { ...sharedCommandOpts, safeReply, detachHandler: handler => detach(handler, { lane: modelsLane }) });
const { registerSubscribeCommands } = await import('../lib/telegram/subscribers.mjs'); // #1688
registerSubscribeCommands(bot, sharedCommandOpts);
const { registerTaskCommands } = await import('../lib/telegram/commands/telegram-task-command.mjs');
const { handleTaskCommand, TASK_COMMAND_NAMES } = registerTaskCommands(bot, { ...sharedCommandOpts, delegation, taskEnabled, safeReply, submitWork, resolveLocale: resolveLocaleFromTelegramCtx });
const { registerFixCommand } = await import('../lib/telegram/commands/telegram-fix-command.mjs');
const { handleFixCommand, FIX_COMMAND_NAMES } = registerFixCommand(bot, { ...sharedCommandOpts, delegation, fixEnabled, safeReply, submitWork, resolveLocale: resolveLocaleFromTelegramCtx, solveOverrides });
const { registerOrganizeCommand } = await import('../lib/telegram/commands/telegram-organize-command.mjs');
const { handleOrganizeCommand, ORGANIZE_COMMAND_NAMES } = registerOrganizeCommand(bot, {
  ...sharedCommandOpts,
  organizeEnabled,
  safeReply,
  safeEditMessageText: (ctx, message, text) => safeEditMessageText(ctx.telegram, message.chat.id, message.message_id, undefined, text, { verbose: VERBOSE }),
});
const { registerAuthCommand } = await import('../lib/telegram/commands/telegram-auth-command.mjs');
const { handleAuthCommand } = registerAuthCommand(bot, { ...sharedCommandOpts, allowedChats, authEnabled, safeReply, detachHandler: handler => detach(handler, { lane: authLane }) });

// Named handler for /solve command - extracted for reuse by text-based fallback (issue #1207)
function ensureQueueExecuteCallback(queue) {
  if (queue.executeCallback) return queue;
  const _t = (s, i) => trackSession(s, i, VERBOSE);
  queue.audit = (event, item, executionUuid) => botLogger.event(event, { queueId: item.id, sessionName: item.sessionName, executionUuid, url: item.url });
  queue.publishRetry = () => instanceState?.tick({ force: true });
  queue.executeCallback = createIsolationAwareQueueCallback(ISOLATION_BACKEND, isolationRunner, _t, createQueueExecuteCallback(executeStartScreen, _t), VERBOSE, CONTAINER_RESOURCE_LIMITS, untrackSession, {
    signal: launchAbortController.signal,
    onLaunching: (item, sessionName, info) => queue.updateItemMessage(item, formatStartingWorkSessionMessage({ sessionName, isolationBackend: info.isolationBackend, infoBlock: item.infoBlock, locale: item.locale })),
    onLaunched: async (item, sessionId, sessionInfo) => {
      if (AUTO_WATCH_MESSAGE && sessionInfo.command === 'solve' && item.ctx) {
        try {
          await startAutoTerminalWatchForSession({ bot, ctx: item.ctx, sessionId, sessionInfo, verbose: VERBOSE });
        } catch {
          console.warn('[telegram-bot] Unable to start terminal watch for ' + sessionId);
        }
      }
    },
  });
  return queue;
}
// /hive coordinates work and is the only direct admission exception.
async function submitWork(ctx, message, command, args, infoBlock, perCommandIsolation, tool, urlContext) {
  const queue = ensureQueueExecuteCallback(getSolveQueue({ verbose: VERBOSE }));
  const url = urlContext.normalized;
  const locale = resolveLocaleFromTelegramCtx(ctx);
  const edit = text => safeEditMessageText(ctx.telegram, message.chat.id, message.message_id, undefined, text);
  const release = launchingUrls.claim(url);
  if (!release) return edit(`Already starting ${escapeMarkdown(url)}`);
  try {
    if (queue.findByUrl(url) || (await hasActiveSessionForUrlAsync(url, VERBOSE)).isActive) return edit(`Already queued or running ${escapeMarkdown(url)}`);
    const check = await queue.canStartCommand({ tool, args, url, locale });
    if (instanceState?.isIntakePaused()) return edit(getStoppedChatRejectMessage(ctx.chat.id, command));
    if (check.rejected) return edit(escapeMarkdown(check.rejectReason || 'Rejected'));
    const position = (queue.getStats().queuedByTool[tool] || 0) + 1;
    await edit(buildSolveQueuedMessage({ locale, tool, position, infoBlock, reason: escapeMarkdown(check.reason || '') }));
    if (instanceState?.isIntakePaused()) return edit(getStoppedChatRejectMessage(ctx.chat.id, command));
    const item = queue.enqueue({ command, args, url, tool, perCommandIsolation, ctx, infoBlock, locale, urlContext, requester: buildUserMention({ user: ctx.from, parseMode: 'Markdown' }) });
    item.messageInfo = { chatId: message.chat.id, messageId: message.message_id, messageThreadId: message.message_thread_id ?? ctx.message?.message_thread_id ?? null };
    await instanceState?.tick();
  } finally {
    release();
  }
}

async function handleSolveCommand(ctx) {
  const solveCommandName = getSolveCommandNameFromText(ctx.message?.text) || 'solve';
  const solveCommandDisplay = `/${solveCommandName}`;
  VERBOSE && console.log(`[VERBOSE] ${solveCommandDisplay} command received`);
  // Add breadcrumb for error tracking
  await addBreadcrumb({
    category: 'telegram.command',
    message: `${solveCommandDisplay} command received`,
    level: 'info',
    data: {
      chatId: ctx.chat?.id,
      chatType: ctx.chat?.type,
      userId: ctx.from?.id,
      username: ctx.from?.username,
    },
  });

  const solveLocale = resolveLocaleFromTelegramCtx(ctx);
  if (!solveEnabled) {
    if (VERBOSE) {
      console.log(`[VERBOSE] ${solveCommandDisplay} ignored: command disabled`);
    }
    await ctx.reply(t('telegram.solve_disabled', {}, { locale: solveLocale }));
    return;
  }
  // Ignore messages sent before bot started
  if (isOldMessage(ctx)) {
    if (VERBOSE) {
      console.log(`[VERBOSE] ${solveCommandDisplay} ignored: old message`);
    }
    return;
  }

  // Check if this is a forwarded message (not allowed)
  // But allow reply messages for URL extraction feature (issue #1922)
  const message = ctx.message;
  if (isForwarded(ctx)) {
    if (VERBOSE) {
      console.log(`[VERBOSE] ${solveCommandDisplay} ignored: forwarded message`);
    }
    return;
  }
  if (!_isGroupChat(ctx)) {
    if (VERBOSE) {
      console.log(`[VERBOSE] ${solveCommandDisplay} ignored: not a group chat`);
    }
    await ctx.reply(t('telegram.solve_only_in_groups', { commandDisplay: solveCommandDisplay }, { locale: solveLocale }), { reply_to_message_id: ctx.message.message_id });
    return;
  }

  if (!isTopicAuthorized(ctx)) {
    if (VERBOSE) {
      console.log(`[VERBOSE] ${solveCommandDisplay} ignored: not authorized`);
    }
    await ctx.reply(buildAuthErrorMessage(ctx), { reply_to_message_id: ctx.message.message_id });
    return;
  }
  // Check if chat is stopped (issue #1081) - reject with same style as queue rejected mode
  const chatId = ctx.chat.id;
  if (isChatStopped(chatId)) {
    VERBOSE && console.log('[VERBOSE] /solve rejected: chat is stopped');
    await safeReply(ctx, getStoppedChatRejectMessage(chatId, 'Solve'), { reply_to_message_id: ctx.message.message_id });
    return;
  }

  VERBOSE && console.log(`[VERBOSE] ${solveCommandDisplay} passed all checks, executing...`);
  // Issue #2194: the incoming text is the only record of what the user actually
  // typed, and the log for that issue did not contain it — so an invisible
  // character in the URL was invisible in the log too. Reveal it here.
  VERBOSE && console.log(`[VERBOSE] ${solveCommandDisplay} raw text: ${revealHiddenCharacters(ctx.message.text)}`);
  const solveToolAlias = getSolveToolAliasFromText(ctx.message.text);
  let userArgs = normalizeRouting(parseCommandArgs(ctx.message.text));

  // Issue #594: strip --show-limits from userArgs (hive-telegram-bot virtual option).
  const solveSL = await handleShowLimitsFlag({ ctx, safeReply, args: userArgs, enabled: SHOW_LIMITS_ENABLED, locale: solveLocale });
  if (solveSL.handled) return;
  const solveShowLimits = solveSL.showLimits;
  userArgs = solveSL.args;
  // Issue #4069: --respect-blockers is a bot option too; it never reaches solve.
  const respectFlag = extractRespectBlockersFlag(userArgs);
  userArgs = respectFlag.args;
  // Issue #1325: a reply without a URL in the arguments takes the link from the replied message.
  // Issue #4067: several links (there or in the command) start one by one, as separate commands.
  const isReply = message.reply_to_message && message.reply_to_message.message_id && !message.reply_to_message.forum_topic_created;
  const linkDeps = { parseGitHubUrl, cleanNonPrintableChars, mentionsGitHubHost };
  const dependencyMode = getDependencyCommandMode(solveCommandName);
  if (dependencyMode) {
    // Issue #4069: /after and /enqueue start one task after the task they name or reply to.
    const parsed = parseDependencyCommand({ userArgs, replyMessage: isReply ? message.reply_to_message : null, deps: linkDeps });
    const launch = resolveDependencyLaunch({ parsed, mode: dependencyMode, solveQueue: await delegation.view(getSolveQueue({ verbose: VERBOSE })), findSessionById: findTrackedSessionByIdentifier, findSessionByUrl: url => findStoppableSessionByUrl(url, VERBOSE), tr: (key, params) => t(key, params, { locale: solveLocale }), escape: escapeMarkdown });
    VERBOSE && console.log(`[VERBOSE] ${solveCommandDisplay}: ${parsed.ok ? `${parsed.target.kind} ${parsed.target.value} -> ${launch.action}` : parsed.error}`);
    if (launch.action === 'reply') return void (await safeReply(ctx, launch.text, { reply_to_message_id: ctx.message.message_id }));
    if (launch.notice) await safeReply(ctx, launch.notice, { reply_to_message_id: ctx.message.message_id });
    return void (await launchSolveTarget(ctx, launch.userArgs, { solveToolAlias, solveLocale, solveShowLimits, solveCommandName: 'solve', dependsOn: launch.dependsOn, respectBlockers: respectFlag.respectBlockers ?? SOLVE_RESPECT_BLOCKERS }));
  }
  const commandUrlArg = await getCommandUrlArg(userArgs, createSolveYargsConfig, ['issue-url']);
  const commandUrlText = commandUrlArg ? cleanNonPrintableChars(commandUrlArg) : '';
  const commandHasUrl = mentionsGitHubHost(commandUrlText) || /^https?:\/\//.test(commandUrlText);
  const targets = planSolveTargets({ userArgs, commandHasUrl, replyMessage: isReply ? message.reply_to_message : null, deps: linkDeps });
  VERBOSE && console.log(`[VERBOSE] ${solveCommandDisplay} targets: ${targets.mode}${targets.urls ? ` (${targets.urls.length} links, ${targets.invalidLinks.length} invalid)` : ''}`);
  if (targets.mode === 'no-link') {
    await safeReply(ctx, t('telegram.no_github_link_in_reply', {}, { locale: solveLocale }), { reply_to_message_id: ctx.message.message_id });
    return;
  }
  const launchOptions = { solveToolAlias, solveLocale, solveShowLimits, solveCommandName };
  if (targets.mode === 'single') return void (await launchSolveTarget(ctx, targets.userArgs, { ...launchOptions, respectBlockers: respectFlag.respectBlockers ?? SOLVE_RESPECT_BLOCKERS }));
  // Issue #4069: unblocked issues start first; the others wait for their blockers in the batch.
  const respectBlockers = respectFlag.respectBlockers ?? BATCH_RESPECT_BLOCKERS;
  const { urls: batchUrls, relations } = respectBlockers ? await prepareBatchBlockers({ urls: targets.urls, fetchRelations: fetchIssueRelations, log: line => VERBOSE && console.log(`[VERBOSE] ${line}`) }) : targets;
  await runSolveBatch({
    ...targets,
    urls: batchUrls,
    locale: solveLocale,
    launch: (args, reject) => launchSolveTarget(ctx, args, { ...launchOptions, reject, respectBlockers, relations }),
    reply: text => safeReply(ctx, text, { reply_to_message_id: ctx.message.message_id }),
    validateLink: link => describeInvalidBatchLink(link, { parseGitHubUrl, validateUrl: url => validateTelegramGitHubUrl(url, { locale: solveLocale }), locale: solveLocale }),
    isStopped: () => isChatStopped(chatId),
    log: line => VERBOSE && console.log(`[VERBOSE] ${line}`),
  });
}

// One link of /solve: validate, then start or queue it. `reject` (issue #4067)
// collects errors for the batch summary instead of replying to each one.
// Issue #4069: `dependsOn` (/after, /enqueue) and `respectBlockers` may make it wait for other tasks.
async function launchSolveTarget(ctx, userArgs, { solveToolAlias, solveLocale, solveShowLimits, solveCommandName, dependsOn = null, respectBlockers = false, relations = null, reject = null }) {
  const fail = async (text, scope = SOLVE_REJECT_SCOPE.TARGET, summary = null) => {
    if (reject) return reject(text, { scope, summary });
    await safeReply(ctx, text, { reply_to_message_id: ctx.message.message_id });
    return { started: false };
  };
  const OPTIONS = SOLVE_REJECT_SCOPE.OPTIONS;
  userArgs = applySolveToolAlias(userArgs, solveToolAlias);
  const { malformed, errors: malformedErrors } = detectMalformedFlags(userArgs);
  if (malformed.length > 0) {
    return fail(`❌ ${escapeMarkdown(malformedErrors.join('\n'))}\n\n${t('telegram.option_syntax_check', {}, { locale: solveLocale })}`, OPTIONS);
  }

  // Issue #2212: a repository URL is accepted too — solve then collects every open
  // issue of that repository into one combined issue (with GitHub native sub-issues)
  // and solves that issue, so a single pull request can close all of them.
  const validation = await validateGitHubUrl(userArgs, { allowedTypes: ['issue', 'pull', 'repo'], createYargsConfig: createSolveYargsConfig, positionalNames: ['issue-url'], locale: solveLocale });
  if (!validation.valid) {
    let errorMsg = `❌ ${validation.error}`; // telegram-markdown-ok: validateTelegramGitHubUrl returns escaped Markdown
    if (validation.suggestion) {
      errorMsg += `\n\n${t('telegram.did_you_mean', { suggestion: validation.suggestion }, { locale: solveLocale })}`; // telegram-markdown-ok: shown in a code span; validateTelegramGitHubUrl percent-encodes backticks
    }
    errorMsg += `\n\n${t('telegram.solve_invalid_url_help', {}, { locale: solveLocale })}`;
    return fail(errorMsg);
  }
  // Issue #2194: the link needed repair, so show what we understood before we act on it.
  if (validation.recoveryNotice) await safeReply(ctx, validation.recoveryNotice, { reply_to_message_id: ctx.message.message_id });
  userArgs = moveArgumentToFront(userArgs, validation.normalizedUrl, cleanNonPrintableChars);
  // Issue #2166: hand the spawned session the same canonical URL that is shown
  // in the chat, so the echo and the actual work can never disagree.
  if (validation.parsed?.canonical && userArgs[0] && cleanNonPrintableChars(userArgs[0]) === validation.normalizedUrl) userArgs[0] = validation.parsed.canonical;
  const { backend: solvePerCommandIsolation, filteredArgs: userArgsWithoutIsolation } = extractIsolationFromArgs(userArgs); // issue #1534
  if (solvePerCommandIsolation && !isValidPerCommandIsolation(solvePerCommandIsolation)) {
    return fail(t('telegram.invalid_isolation', { value: escapeMarkdown(solvePerCommandIsolation) }, { locale: solveLocale }), OPTIONS);
  }
  const mergedSolveArgs = mergeArgsWithOverrides(userArgsWithoutIsolation, solveOverrides);
  const { backend: solveOverrideIsolation, filteredArgs: isolationFilteredArgs } = extractIsolationFromArgs(mergedSolveArgs);
  let args = isolationFilteredArgs;
  if (solveOverrideIsolation && !isValidPerCommandIsolation(solveOverrideIsolation)) {
    return fail(t('telegram.invalid_locked_isolation', { value: escapeMarkdown(solveOverrideIsolation) }, { locale: solveLocale }), OPTIONS);
  }
  const effectiveSolveIsolation = solveOverrideIsolation || solvePerCommandIsolation;

  const solveTool = getCommandTool(args);
  // Validate model name with helpful error message (before yargs validation)
  const modelError = await validateRuntimeModelInArgs(args, solveTool);
  if (modelError) {
    return fail(`❌ ${escapeMarkdown(modelError)}`, OPTIONS);
  }
  // Issue #1482: Validate --base-branch early to reject URLs and invalid branch names
  const branchError = validateBranchInArgs(args);
  if (branchError) {
    return fail(`❌ ${escapeMarkdown(branchError)}`, OPTIONS);
  }
  const { malformed: mergedMalformed, errors: mergedMalformedErrors } = detectMalformedFlags(args);
  if (mergedMalformed.length > 0) {
    return fail(`❌ ${escapeMarkdown(mergedMalformedErrors.join('\n'))}\n\n${t('telegram.option_syntax_check', {}, { locale: solveLocale })}`, OPTIONS);
  }
  // Validate merged arguments using solve's yargs config
  let parsedSolveArgs;
  try {
    parsedSolveArgs = await parseArgsWithYargs(args, yargs, createSolveYargsConfig);
  } catch (error) {
    return fail(t('telegram.invalid_options', { message: escapeMarkdownKeepingCodeSpans(error.message || String(error)) }, { locale: solveLocale }), OPTIONS);
  }
  // Issue #1552 + #1694: Validate GitHub entity existence before queueing/executing.
  // Honor the parsed --auto-accept-invite (now default-on per #1694), so --no-auto-accept-invite
  // disables the pre-check while the default path still accepts pending invites for the target repo/org.
  if (!validation.parsed.provider && parsedSolveArgs?.autoAcceptInvite && validation.parsed.owner && validation.parsed.repo) {
    try {
      await (await import('../lib/github/repositories/accept-invite.mjs')).autoAcceptInviteForRepo(validation.parsed.owner, validation.parsed.repo, async () => {}, false);
    } catch (e) {
      VERBOSE && console.log(`[VERBOSE] Auto-accept invite pre-check failed: ${e.message}`);
    }
  }
  // Issue #1714: read the parsed argv (default-on per #1694) instead of the raw args list,
  // so the invite hint is suppressed on the default-on path where the literal flag is absent.
  const entityCheck = await validateGitHubEntityExistence({ provider: validation.parsed.provider, owner: validation.parsed.owner, repo: validation.parsed.repo, number: validation.parsed.number, type: validation.parsed.type, baseBranch: parsedSolveArgs?.baseBranch, verbose: VERBOSE, autoAcceptInvite: !!parsedSolveArgs?.autoAcceptInvite });
  if (!entityCheck.valid) {
    return fail(`❌ ${escapeMarkdown(entityCheck.error)}`);
  }
  // Issue #2266: answer an empty repository directly. The CLI repeats the
  // check for direct use and races; preflight errors fall through to it.
  const repositoryPreflight = await preflightRepositoryTarget({ ctx, parsed: validation.parsed, locale: solveLocale, selection: repositoryModeSelectionFromArgv(parsedSolveArgs), onError: error => VERBOSE && console.log(`[VERBOSE] Repository no-work preflight failed; continuing with /solve: ${error.message || error}`) });
  if (repositoryPreflight.repliedNoWork) return { started: false };
  // Issue #3108: a repository with a single open issue is solved as that issue.
  const singleIssueRedirect = repositoryPreflight.singleIssue && redirectRepositoryArgsToSingleIssue({ args, parsed: validation.parsed, singleIssue: repositoryPreflight.singleIssue });
  if (singleIssueRedirect) {
    VERBOSE && console.log(`[VERBOSE] Repository has a single open issue; solving ${singleIssueRedirect.parsed.canonical} directly`);
    args = singleIssueRedirect.args;
    validation.parsed = singleIssueRedirect.parsed;
  }
  // Use the canonical URL from validation to ensure consistent duplicate
  // detection (issue #1080) and to echo back only what the bot interpreted —
  // a `#issuecomment-…` fragment is never used to resolve the target (#2166).
  const normalizedUrl = validation.parsed.canonical || validation.parsed.normalized;

  const requester = buildUserMention({ user: ctx.from, parseMode: 'Markdown' });
  // #1228: only user options; #1460: escape; #1688: 'Issue:' / 'Pull request:' label so completion can append PR link.
  const userOptionsRaw = userArgs.slice(1).join(' ');
  let infoBlock = buildTelegramInfoBlock({
    locale: solveLocale,
    requester,
    urlKind: validation.parsed?.type === 'pull' ? 'pullRequest' : validation.parsed?.type === 'repo' ? 'url' : 'issue', // #2212: a repository URL is neither an issue nor a pull request
    url: escapeMarkdown(normalizedUrl),
    resolvedIssueUrl: entityCheck.resolvedIssueUrl,
    optionsRaw: userOptionsRaw ? escapeMarkdown(userOptionsRaw) : '',
    lockedOptions: solveOverrides.length > 0 ? escapeMarkdown(solveOverrides.join(' ')) : '',
  });
  const solveQueue = getSolveQueue({ verbose: VERBOSE });
  const lookup = dependsOn || respectBlockers ? await delegation.view(solveQueue) : solveQueue;
  const tr = (key, params) => t(key, params, { locale: solveLocale });
  const findSessionByUrl = url => findStoppableSessionByUrl(url, VERBOSE);
  const waitPlan = await planSolveLaunchWait({ dependsOn, respectBlockers, tr, escape: escapeMarkdown, planBlockers: () => planBlockerWait({ url: normalizedUrl, relations, fetchRelations: fetchIssueRelations, solveQueue: lookup, findSessionById: findTrackedSessionByIdentifier, findSessionByUrl, log: line => VERBOSE && console.log(`[VERBOSE] ${line}`) }) });
  if (waitPlan.action === 'reject') return fail(t('telegram.solve_rejected', { infoBlock, reason: waitPlan.reason }, { locale: solveLocale }), SOLVE_REJECT_SCOPE.TARGET, `🚫 ${waitPlan.reason}`); // telegram-markdown-ok: planSolveLaunchWait escapes the links
  const waitTargets = waitPlan.action === 'wait' ? waitPlan.targets : [];
  // Check for duplicate URL in queue (issue #1080); the task this one waits for is not a duplicate (#4069)
  const existingItem = lookup.findLaunchConflict(normalizedUrl, waitTargets);
  if (existingItem) {
    const statusText = existingItem.status === 'starting' || existingItem.status === 'started' ? 'being processed' : 'already in the queue';
    return fail(t('telegram.url_status_active', { statusText, url: escapeMarkdown(normalizedUrl), status: existingItem.status }, { locale: solveLocale })); // telegram-markdown-ok: status is a QueueItemStatus value (queued, waiting, starting, ...)
  }
  // The launch below runs in the background, so a second command for the same
  // URL can arrive before the session is tracked; the claim covers that window.
  const releaseLaunchClaim = launchingUrls.claim(normalizedUrl);
  if (!releaseLaunchClaim) {
    return fail(t('telegram.url_status_active', { statusText: 'being processed', url: escapeMarkdown(normalizedUrl), status: 'starting' }, { locale: solveLocale }));
  }
  try {
    // Issue #1567: Prevent concurrent sessions on the same PR/issue
    const activeSession = await hasActiveSessionForUrlAsync(normalizedUrl, VERBOSE);
    if (activeSession.isActive && !isAwaitedTaskUrl(waitTargets, normalizedUrl)) {
      const messageKey = activeSession.status === 'paused' ? 'telegram.url_session_paused' : 'telegram.url_session_running';
      return fail(t(messageKey, { url: escapeMarkdown(normalizedUrl), session: activeSession.sessionName }, { locale: solveLocale })); // telegram-markdown-ok: telegram.url_session_running shows the session name in a code span
    }
    if (instanceState?.isIntakePaused()) return fail(getStoppedChatRejectMessage(ctx.chat.id, 'Solve'));
    const delegated = await delegation.delegate('solve', injectLanguageIfMissing(args, solveLocale), text => safeReply(ctx, text + '\n\n' + infoBlock, { reply_to_message_id: ctx.message.message_id }), waitTargets.length ? { ids: waitTargets.map(target => target.item?.id), mode: waitPlan.mode } : null);
    if (delegated) return delegated;
    const queueStats = solveQueue.getStats();
    const check = waitTargets.length ? {} : await solveQueue.canStartCommand({ tool: solveTool, args, locale: solveLocale, url: normalizedUrl });
    // Handle rejection: threshold strategy is 'reject' — fail immediately (issue #1267)
    if (check.rejected) {
      return fail(t('telegram.solve_rejected', { infoBlock, reason: escapeMarkdown(check.rejectReason || 'Unknown') }, { locale: solveLocale }), SOLVE_REJECT_SCOPE.TARGET, `🚫 ${escapeMarkdown(check.rejectReason || 'Unknown')}`);
    }

    // Issue #1688: parsed URL context lets the completion message look up linked PRs.
    const solveUrlContext = validation.parsed ? { owner: validation.parsed.owner, repo: validation.parsed.repo, number: validation.parsed.number, type: validation.parsed.type, normalized: normalizedUrl, provider: validation.parsed.provider, resolvedIssueUrl: entityCheck.resolvedIssueUrl } : null;
    const toolQueuedCount = queueStats.queuedByTool[solveTool] || 0; // tool-specific queue count (#1551)
    // Issue #378: propagate user's effective Telegram locale to the spawned solve session.
    const argsWithLocale = injectLanguageIfMissing(args, solveLocale);

    // Issue #594: append "Limits at start" to infoBlock; thread snapshot via sessionInfo.
    let solveLimitsAtStart = null;
    if (solveShowLimits) ({ infoBlock, limitsAtStart: solveLimitsAtStart } = await captureStartSnapshotAndAppend({ infoBlock, tool: solveTool, verbose: VERBOSE, limitsLib, commandLabel: '/solve', locale: solveLocale }));
    if (instanceState?.isIntakePaused()) return fail(getStoppedChatRejectMessage(ctx.chat.id, 'Solve'));
    ensureQueueExecuteCallback(solveQueue);
    const itemOptions = { url: normalizedUrl, args: argsWithLocale, ctx, requester, infoBlock, commandAlias: solveCommandName, tool: solveTool, perCommandIsolation: effectiveSolveIsolation, urlContext: solveUrlContext, showLimits: solveShowLimits, limitsAtStart: solveLimitsAtStart, locale: solveLocale };
    const waits = waitTargets.length > 0; // #4069: kept out of the tool queue until the awaited tasks are done
    const queueMessage = waits ? buildSolveWaitingForTasksMessage({ locale: solveLocale, infoBlock, waitingText: waitPlan.waitingText }) : buildSolveQueuedMessage({ locale: solveLocale, tool: solveTool, position: toolQueuedCount + 1, infoBlock, reason: check.reason ? escapeMarkdown(check.reason) : '' }); // tool-specific position (#1551)
    const queuedMessage = await safeReply(ctx, queueMessage, { reply_to_message_id: ctx.message.message_id });
    if (instanceState?.isIntakePaused()) return fail(getStoppedChatRejectMessage(ctx.chat.id, 'Solve'));
    const queueItem = waits ? solveQueue.enqueueAfter({ ...itemOptions, waitingReason: waitPlan.waitingText }, { targets: waitTargets, mode: waitPlan.mode }) : solveQueue.enqueue(itemOptions);
    queueItem.messageInfo = {
      chatId: queuedMessage.chat.id,
      messageId: queuedMessage.message_id,
      messageThreadId: queuedMessage.message_thread_id ?? ctx.message?.message_thread_id ?? null,
    };
    await instanceState?.tick();
    return { started: true };
  } finally {
    releaseLaunchClaim();
  }
}

const detachedSolveCommand = detach(handleSolveCommand);
bot.command(
  [...SOLVE_COMMAND_NAMES, ...AFTER_COMMAND_NAMES].map(command => new RegExp(`^${command}$`, 'i')), // #4069: /after, /enqueue
  detachedSolveCommand
);
// Named handler for /hive command - extracted for reuse by text-based fallback (issue #1207)
async function handleHiveCommand(ctx) {
  if (VERBOSE) {
    console.log('[VERBOSE] /hive command received');
  }

  // Add breadcrumb for error tracking
  await addBreadcrumb({
    category: 'telegram.command',
    message: '/hive command received',
    level: 'info',
    data: {
      chatId: ctx.chat?.id,
      chatType: ctx.chat?.type,
      userId: ctx.from?.id,
      username: ctx.from?.username,
    },
  });
  const hiveLocale = resolveLocaleFromTelegramCtx(ctx);
  if (!hiveEnabled) {
    if (VERBOSE) {
      console.log('[VERBOSE] /hive ignored: command disabled');
    }
    await ctx.reply(t('telegram.hive_disabled', {}, { locale: hiveLocale }));
    return;
  }

  // Ignore messages sent before bot started
  if (isOldMessage(ctx)) {
    if (VERBOSE) {
      console.log('[VERBOSE] /hive ignored: old message');
    }
    return;
  }
  // Ignore forwarded or reply messages
  if (isForwardedOrReply(ctx)) {
    if (VERBOSE) {
      console.log('[VERBOSE] /hive ignored: forwarded or reply');
    }
    return;
  }

  if (!_isGroupChat(ctx)) {
    if (VERBOSE) {
      console.log('[VERBOSE] /hive ignored: not a group chat');
    }
    await ctx.reply(t('telegram.hive_only_in_groups', {}, { locale: hiveLocale }), { reply_to_message_id: ctx.message.message_id });
    return;
  }
  if (!isTopicAuthorized(ctx)) {
    if (VERBOSE) {
      console.log('[VERBOSE] /hive ignored: not authorized');
    }
    await ctx.reply(buildAuthErrorMessage(ctx), { reply_to_message_id: ctx.message.message_id });
    return;
  }

  // Check if chat is stopped (issue #1081) - reject with same style as queue rejected mode
  const chatId = ctx.chat.id;
  if (isChatStopped(chatId)) {
    VERBOSE && console.log('[VERBOSE] /hive rejected: chat is stopped');
    await safeReply(ctx, getStoppedChatRejectMessage(chatId, 'Hive'), { reply_to_message_id: ctx.message.message_id });
    return;
  }
  VERBOSE && console.log('[VERBOSE] /hive passed all checks, executing...');

  let userArgs = normalizeRouting(parseCommandArgs(ctx.message.text));
  // Issue #594: see /solve handler.
  const hiveSL = await handleShowLimitsFlag({ ctx, safeReply, args: userArgs, enabled: SHOW_LIMITS_ENABLED, locale: hiveLocale });
  if (hiveSL.handled) return;
  const hiveShowLimits = hiveSL.showLimits;
  userArgs = hiveSL.args;

  // Issue #1102: Allow issues_list/pulls_list URLs and normalize to repo URLs
  const validation = await validateGitHubUrl(userArgs, { allowedTypes: ['repo', 'organization', 'user', 'issues_list', 'pulls_list'], commandName: 'hive', createYargsConfig: createHiveYargsConfig, positionalNames: ['github-url'], locale: hiveLocale });
  if (!validation.valid) {
    let errorMsg = `❌ ${validation.error}`; // telegram-markdown-ok: validateTelegramGitHubUrl returns escaped Markdown
    if (validation.suggestion) errorMsg += `\n\n${t('telegram.did_you_mean', { suggestion: validation.suggestion }, { locale: hiveLocale })}`; // telegram-markdown-ok: shown in a code span; validateTelegramGitHubUrl percent-encodes backticks
    errorMsg += `\n\n${t('telegram.hive_invalid_url_help', {}, { locale: hiveLocale })}`;
    await safeReply(ctx, errorMsg, { reply_to_message_id: ctx.message.message_id });
    return;
  }
  // Issue #2194: the link needed repair, so show what we understood before we act on it.
  if (validation.recoveryNotice) await safeReply(ctx, validation.recoveryNotice, { reply_to_message_id: ctx.message.message_id });
  // Normalize issues_list/pulls_list to base repo URL, or use cleaned URL
  let normalizedArgs = moveArgumentToFront(userArgs, validation.normalizedUrl, cleanNonPrintableChars);
  const p = validation.parsed;
  if (p && (p.type === 'issues_list' || p.type === 'pulls_list')) {
    normalizedArgs[0] = buildUrl({ ...p, type: 'repo' });
    if (VERBOSE) console.log(`[VERBOSE] /hive: Normalized ${p.type} URL to repo URL: ${normalizedArgs[0]}`);
  } else if (validation.normalizedUrl && validation.normalizedUrl !== userArgs[0]) normalizedArgs[0] = validation.normalizedUrl;
  const { backend: hivePerCommandIsolation, filteredArgs: normalizedArgsWithoutIsolation } = extractIsolationFromArgs(normalizedArgs); // issue #1534
  if (hivePerCommandIsolation && !isValidPerCommandIsolation(hivePerCommandIsolation)) {
    await safeReply(ctx, t('telegram.invalid_isolation', { value: escapeMarkdown(hivePerCommandIsolation) }, { locale: hiveLocale }), { reply_to_message_id: ctx.message.message_id });
    return;
  }
  const mergedHiveArgs = mergeArgsWithOverrides(normalizedArgsWithoutIsolation, hiveOverrides);
  const { backend: hiveOverrideIsolation, filteredArgs: args } = extractIsolationFromArgs(mergedHiveArgs);
  if (hiveOverrideIsolation && !isValidPerCommandIsolation(hiveOverrideIsolation)) {
    await safeReply(ctx, t('telegram.invalid_locked_isolation', { value: escapeMarkdown(hiveOverrideIsolation) }, { locale: hiveLocale }), { reply_to_message_id: ctx.message.message_id });
    return;
  }
  const effectiveHiveIsolation = hiveOverrideIsolation || hivePerCommandIsolation;

  const hiveTool = getCommandTool(args);

  // Validate model name with helpful error message (before yargs validation)
  const hiveModelError = await validateRuntimeModelInArgs(args, hiveTool);
  if (hiveModelError) {
    await safeReply(ctx, `❌ ${escapeMarkdown(hiveModelError)}`, { reply_to_message_id: ctx.message.message_id });
    return;
  }
  // Issue #1482: Validate branch flags early to reject URLs and invalid branch names
  const hiveBranchError = validateBranchInArgs(args);
  if (hiveBranchError) {
    await safeReply(ctx, `❌ ${escapeMarkdown(hiveBranchError)}`, { reply_to_message_id: ctx.message.message_id });
    return;
  }
  // Validate merged arguments using hive's yargs config
  try {
    await parseArgsWithYargs(args, yargs, createHiveYargsConfig);
  } catch (error) {
    await safeReply(ctx, t('telegram.invalid_options', { message: escapeMarkdownKeepingCodeSpans(error.message || String(error)) }, { locale: hiveLocale }), {
      reply_to_message_id: ctx.message.message_id,
    });
    return;
  }

  const requester = buildUserMention({ user: ctx.from, parseMode: 'Markdown' });
  // Issue #1228: Show only user-provided options (exclude locked overrides to avoid duplication)
  // Issue #1460: Escape options text to prevent Markdown parsing errors
  const userOptionsRaw = normalizedArgs.slice(1).join(' ');
  let infoBlock = buildTelegramInfoBlock({
    locale: hiveLocale,
    requester,
    urlKind: 'url',
    url: escapeMarkdown(args[0]),
    optionsRaw: userOptionsRaw ? escapeMarkdown(userOptionsRaw) : '',
    lockedOptions: hiveOverrides.length > 0 ? escapeMarkdown(hiveOverrides.join(' ')) : '',
  });
  // Issue #594: see /solve handler.
  let hiveLimitsAtStart = null;
  if (hiveShowLimits) ({ infoBlock, limitsAtStart: hiveLimitsAtStart } = await captureStartSnapshotAndAppend({ infoBlock, tool: hiveTool, verbose: VERBOSE, limitsLib, commandLabel: '/hive', locale: hiveLocale }));

  if (await delegation.delegate('hive', injectLanguageIfMissing(args, hiveLocale), text => safeReply(ctx, text, { reply_to_message_id: ctx.message.message_id }))) return;
  const startingMessage = await safeReply(ctx, formatStartingWorkSessionMessage({ infoBlock, locale: hiveLocale }), { reply_to_message_id: ctx.message.message_id });
  // Issue #378: propagate user's effective Telegram locale to the spawned hive session.
  const hiveArgsWithLocale = injectLanguageIfMissing(args, hiveLocale);
  await executeAndUpdateMessage(ctx, startingMessage, 'hive', hiveArgsWithLocale, infoBlock, effectiveHiveIsolation, hiveTool, null, { showLimits: hiveShowLimits, limitsAtStart: hiveLimitsAtStart, locale: hiveLocale });
}
const detachedHiveCommand = detach(handleHiveCommand);
bot.command(/^hive$/i, detachedHiveCommand);

const { registerTopCommand } = await import('../lib/telegram/commands/telegram-top-command.mjs');
const { registerStartStopCommands } = await import('../lib/telegram/commands/telegram-start-stop-command.mjs');
const { registerPauseResumeCommands } = await import('../lib/telegram/commands/telegram-pause-resume-command.mjs');
const { registerLogCommand } = await import('../lib/telegram/commands/telegram-log-command.mjs');
registerTopCommand(bot, sharedCommandOpts);
const { handleStopCommand } = registerStartStopCommands(bot, { ...sharedCommandOpts, signal: launchAbortController.signal, getSolveQueue, getActiveSessions, stopTrackedDockerSession, findRunningSessionByUrl: (url, verbose) => findStoppableSessionByUrl(url, verbose) });
const taskControlHandlers = registerPauseResumeCommands(bot, { ...sharedCommandOpts, getSolveQueue, isIntakePaused: instanceState?.isIntakePaused, claimUrl: url => launchingUrls.claim(url.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()) });
await registerLogCommand(bot, sharedCommandOpts);
await registerTerminalWatchCommand(bot, sharedCommandOpts);
// Issue #1745: hidden /tokens command for chat owners (private DMs only,
// undocumented, masked output). Lets operators audit which local tokens are
// live in the bot's environment so they can search for accidental leaks.
const { registerTokensCommand } = await import('../lib/telegram/commands/telegram-tokens-command.mjs');
registerTokensCommand(bot, { ...sharedCommandOpts, allowedChats });

// Issue #1745: register the leak-warning DM hook. The interactive bridge
// fires reportInteractiveLeak() whenever it has to mask a known-local token
// in an outbound PR comment. We DM every operator (chat creator) of every
// allowlisted chat so at least one of them sees it quickly.
const { registerLeakNotifier } = await import('../lib/telegram/leak-notifier.mjs');
registerLeakNotifier(async ({ owner, repo, prNumber, tokenHits = [] }) => {
  if (!allowedChats || allowedChats.length === 0) return;
  const where = prNumber ? `${owner}/${repo}#${prNumber}` : `${owner}/${repo}`;
  const sources = tokenHits.length ? tokenHits.map(h => `${escapeMarkdown(h.name)} (${escapeMarkdown(h.source)})`).join(', ') : 'unknown';
  const text = `🚨 *Token-leak event*\n\nA known local token was about to be published in *${where}* and was masked by the sanitizer just in time.\n\nTokens detected: ${sources}\n\nRotate the affected secret(s) now and check public surfaces (GitHub comments, gists, Slack) for any prior copies.`;
  for (const chatId of allowedChats) {
    try {
      // eslint-disable-next-line no-await-in-loop -- startup validation and owner DMs run one chat at a time; neither is on the update path
      const member = await bot.telegram.getChatMember(chatId, chatId).catch(() => null);
      // For groups, getChatMember(chatId, chatId) returns the chat itself; we
      // really want the creator. Fall back to getChatAdministrators.
      let ownerUserId = null;
      if (member && member.status === 'creator' && member.user?.id) {
        ownerUserId = member.user.id;
      } else {
        // eslint-disable-next-line no-await-in-loop -- startup validation and owner DMs run one chat at a time; neither is on the update path
        const admins = await bot.telegram.getChatAdministrators(chatId).catch(() => []);
        const creator = (admins || []).find(a => a.status === 'creator');
        if (creator && creator.user?.id) ownerUserId = creator.user.id;
      }
      if (ownerUserId) {
        // eslint-disable-next-line no-await-in-loop -- startup validation and owner DMs run one chat at a time; neither is on the update path
        await safeSendMessage(bot.telegram, ownerUserId, text, { verbose: VERBOSE }).catch(err => {
          console.warn(`[telegram-leak-notifier] DM to user ${ownerUserId} (chat ${chatId}) failed: ${err.message}`);
        });
      }
    } catch (err) {
      console.warn(`[telegram-leak-notifier] could not notify owner of chat ${chatId}: ${err.message}`);
    }
  }
});
// Add message listener for verbose debugging
if (VERBOSE) {
  bot.on('message', (ctx, next) => {
    const msg = ctx.message;
    console.log('[VERBOSE] Message:', {
      chatId: ctx.chat?.id,
      chatType: ctx.chat?.type,
      isForum: ctx.chat?.is_forum,
      isTopicMsg: msg?.is_topic_message,
      threadId: msg?.message_thread_id,
      date: msg?.date,
      text: msg?.text?.substring(0, 100),
      user: ctx.from?.username || ctx.from?.id,
      botStartTime: BOT_START_TIME,
      isOld: isOldMessage(ctx),
      isForwarded: isForwardedOrReply(ctx),
      isAuthorized: isChatAuthorized(ctx.chat?.id),
    });
    if (msg) {
      console.log('[VERBOSE] Msg fields:', Object.keys(msg));
      // Log entities for command matching diagnostics (issue #1207)
      if (msg.entities) {
        console.log('[VERBOSE] Entities:', JSON.stringify(msg.entities));
      }
      console.log('[VERBOSE] Forward/reply:', {
        forward_origin: msg.forward_origin,
        forward_from: msg.forward_from,
        forward_from_chat: msg.forward_from_chat,
        forward_date: msg.forward_date,
        reply_to_message: msg.reply_to_message,
        reply_id: msg.reply_to_message?.message_id,
        forum_topic_created: msg.reply_to_message?.forum_topic_created,
      });
    }
    return next();
  });
}

// Text-based fallback for command matching (issue #1207)
// Telegraf's bot.command() relies on Telegram's bot_command entities. In rare cases,
// messages may not have the expected entity at offset 0 (e.g., certain clients, edge cases
// with message formatting, or entity ordering), causing bot.command() to silently skip
// the message. This fallback uses text pattern matching to catch those missed commands.
// It runs AFTER bot.command() handlers, so it only fires when entity-based matching fails.
// /subscribe + /unsubscribe (#1688) are intentionally not in the text fallback — Telegraf's bot.command() is sufficient.
// Commands with slow work use the same background wrappers as their bot.command() registrations.
const detachedTaskCommand = detach(handleTaskCommand);
const detachedFixCommand = detach(handleFixCommand);
const detachedOrganizeCommand = detach(handleOrganizeCommand);
const fallbackHandlers = {
  ...Object.fromEntries([...SOLVE_COMMAND_NAMES, ...AFTER_COMMAND_NAMES].map(command => [command, detachedSolveCommand])),
  ...Object.fromEntries(TASK_COMMAND_NAMES.map(command => [command, detachedTaskCommand])),
  ...Object.fromEntries(FIX_COMMAND_NAMES.map(command => [command, detachedFixCommand])),
  ...Object.fromEntries(ORGANIZE_COMMAND_NAMES.map(command => [command, detachedOrganizeCommand])),
  auth: detach(handleAuthCommand, { lane: authLane }),
  hive: detachedHiveCommand,
  merge: detach(handleMergeCommand, { lane: mergeLane }),
  queue: handleSolveQueueCommand,
  models: detach(handleModelsCommand, { lane: modelsLane }),
  stop: detach(handleStopCommand),
  ...taskControlHandlers,
};
bot.on('message', async (ctx, next) => {
  const text = ctx.message?.text;
  if (!text) return next();
  // Extract command from text using the testable filter function
  // Note: We pass null for botUsername here and check it separately with ctx.me
  // which is set by Telegraf after bot initialization
  const extracted = extractCommandFromText(text);
  if (!extracted) return next();

  // If command mentions a specific bot, verify it's us
  if (extracted.botMention) {
    const myUsername = ctx.me; // Telegraf sets this from getMe()
    if (!myUsername || extracted.botMention.toLowerCase() !== myUsername.toLowerCase()) {
      return next(); // Command is for a different bot or we can't verify
    }
  }
  const handler = fallbackHandlers[extracted.command];
  if (!handler) return next();
  // Log that fallback was triggered - this indicates bot.command() entity matching failed
  console.warn(`[WARNING] Command /${extracted.command} matched by text fallback, not by entity-based bot.command(). ` + `Entities: ${JSON.stringify(ctx.message.entities || [])}. ` + `User: ${ctx.from?.username || ctx.from?.id}. ` + `This may indicate a Telegram client entity issue (issue #1207).`);

  await handler(ctx);
});
// Errors thrown while handling an update (and by background command jobs)
// are logged, reported and answered in lib/telegram/update-error.mjs.
bot.catch(handleUpdateError);
// Track shutdown state to prevent startup messages after shutdown
let isShuttingDown = false;

console.log('🤖 SwarmMindBot is starting...');
console.log('Bot token:', maskToken(BOT_TOKEN));
if (allowedChats && allowedChats.length > 0) {
  console.log('Allowed chats (lino):', lino.format(allowedChats));
} else {
  console.log('Allowed chats: All (no restrictions)');
}
if (allowedTopics && allowedTopics.length > 0) {
  console.log('Allowed topics (lino):', lino.formatLinks(allowedTopics));
}
console.log('Commands enabled:', { solve: solveEnabled, hive: hiveEnabled, task: taskEnabled, fix: fixEnabled, organize: organizeEnabled, auth: authEnabled });
if (solveOverrides.length > 0) console.log('Solve overrides (lino):', lino.format(solveOverrides));
if (hiveOverrides.length > 0) console.log('Hive overrides (lino):', lino.format(hiveOverrides));
if (VERBOSE) {
  console.log('[VERBOSE] Verbose logging enabled');
  console.log('[VERBOSE] Bot start time (Unix):', BOT_START_TIME);
  console.log('[VERBOSE] Bot start time (ISO):', new Date(BOT_START_TIME * 1000).toISOString());
}
// Launch bot with retry logic (issue #1240: handle 409 Conflict with exponential backoff)
// The launcher handles deleteWebhook + bot.launch() with retry on transient errors.
// Non-retryable errors (401 Unauthorized) cause immediate exit.
(await import('../codex-state/shared.mjs')).watchOperatorAuth(launchAbortController.signal);
let sessionMonitoringTimer = null;
let formalAiMaintenance = null;
let routerMaintenance = null;
let mergedPullRequestSweeper = null; // issue #3356: merges done outside Hive Mind
let launchAnnouncementShown = false;

// Issue #2823: a launched /solve task is not a completed one. Tell the queue
// how each tracked session ended so /queue lists it as Completed or Failed.
const sessionCompletionQueue = getSolveQueue({ verbose: VERBOSE });
addSessionCompletionListener(event => sessionCompletionQueue.recordSessionCompletion(event));
function startSessionMonitoringOnce() {
  if (sessionMonitoringTimer) return;
  // Issue #2134: the monitor needs the isolation runner to start a recovery
  // working session when `--on-session-kill=resume` is in effect.
  // Issue #2801: it also applies and lifts the Docker task CPU penalty.
  sessionMonitoringTimer = startSessionMonitoring(bot, VERBOSE, 30000, { signal: launchAbortController.signal, isolationRunner, cpuPenalty: CONTAINER_CPU_PENALTY });
}
// Issue #2146 (PR #2147 review): stop the Formal AI sidecar once no Formal AI
// task holds a lease, then — while the host is idle — update its image (with a
// non-destructive memory migration) and refresh the agentic CLIs. Every step is
// best-effort and never blocks the bot.
function startFormalAiMaintenanceOnce() {
  if (formalAiMaintenance) return;
  formalAiMaintenance = startFormalAiMaintenance({
    verbose: VERBOSE,
    log: async message => {
      console.log(message);
    },
  });
}

// Issue #2164 (R5): the router sidecar must only run while at least one task
// uses it. A task that finishes releases its own lease, but a killed task or a
// host reboot leaves one behind — this tick reconciles those against Docker and
// stops an idle router. The audit data volume is never removed.
function startRouterMaintenanceOnce() {
  if (routerMaintenance) return;
  routerMaintenance = startRouterMaintenance({
    verbose: VERBOSE,
    log: async message => {
      console.log(message);
    },
  });
}

// Issue #1927 (requirements #3/#4): a periodic timestamped heartbeat so the "last
// time the bot was alive" is always discoverable from the log. The heartbeat
// logic lives in lib/telegram/state/lifecycle.mjs so it can be unit tested.
const heartbeat = createHeartbeat({ logger: botLogger, getActiveSessionCount, getHandlerStats: () => ({ ...handlerWatchdog.getStats(), background: getBackgroundTaskStats(), launchingUrls: launchingUrls.size }) });
async function onBotLaunched() {
  if (isShuttingDown || launchAnnouncementShown) return;
  launchAnnouncementShown = true;
  void discoverTelegramPeers().catch(error => console.warn('Telegram startup discovery failed', error.code || error.name));

  console.log('✅ SwarmMindBot is now running!');
  console.log('Press Ctrl+C to stop');
  botLogger.event('bot_launched', { pid: process.pid, botStartTime: BOT_START_TIME });
  // Issue #1927 (requirements #2/#4): after a restart, reload sessions that were
  // still being tracked when the previous process died and re-register them so
  // the monitor resumes watching — and finally reports any that were killed while
  // the bot was down. Done before starting the monitor so the first tick already
  // sees the resumed sessions.
  // Issue #2189: before replaying the durable store, let `$ --resume-all`
  // settle the isolation backend's own record — a restart orphans the detached
  // completion watchers, so an execution that ended while the bot was down has
  // nobody left to write its exit.
  const replay = await resumeSessionsOnLaunch({
    resumeTrackedSessions: supervised ? options => resumeTrackedSessions({ ...options, strict: true }) : resumeTrackedSessions,
    reconcileIsolationSessions: typeof isolationRunner?.resumeAllIsolationSessions === 'function' ? ({ verbose }) => isolationRunner.resumeAllIsolationSessions({ verbose }) : null,
    botStartTime: supervised ? launchedAtMs / 1000 : BOT_START_TIME,
    verbose: VERBOSE,
    logger: botLogger,
  });
  if (supervised && (replay.error || replay.reconciliation.error || replay.skipped.length)) throw new Error('Controller could not restore session state');
  if (isShuttingDown) return;

  // Issue #4143: restore subscribers and the queued tasks of the previous instance, then publish the state.
  const stateLib = await import('../lib/telegram/state/instance-state.mjs');
  const subscribersLib = await import('../lib/telegram/subscribers.mjs');
  if (isShuttingDown) return;
  const queue = getSolveQueue({ verbose: VERBOSE });
  await queue.hydrateRecentFailures({ isQueued: id => Boolean(bot.telegram.restoreReceipt?.(id)) }).catch(error => console.warn('[solve_queue] Failed history unavailable', error.code || error.name));
  const restore = tasks => stateLib.restoreQueuedTasks({ tasks, queue: ensureQueueExecuteCallback(queue), telegram: bot.telegram, isUrlActive: url => hasActiveSessionForUrlAsync(url, VERBOSE), log: message => console.log(`[bot-state] ${message}`) });
  await instanceState?.start({ queue: delegation.remoteOnly ? null : queue, getActiveSessions, getSubscribers: subscribersLib.getSubscribers, restoreSubscribers: subscribersLib.restoreSubscribers, onSubscribersChanged: subscribersLib.onSubscribersChanged, getStoppedChats: chatStopModule.getStoppedChats, restoreStoppedChats: chatStopModule.restoreStoppedChats, onStoppedChatsChanged: chatStopModule.onStoppedChatsChanged, getLaunchingCount: () => launchingUrls.size + otherDirectLaunches, restore: delegation.remoteOnly ? null : restore });
  if (isShuttingDown) return;
  startIntake?.(launchAbortController.signal);
  startSessionMonitoringOnce();
  startFormalAiMaintenanceOnce();
  startRouterMaintenanceOnce();
  if (!config.dryRun) mergedPullRequestSweeper ||= startMergedPullRequestSweeper({ scopes: [sweepScope({ author: '@me' })], logger: async message => console.log(message) });
  heartbeat.start();
  if (supervised) {
    const { checkpointHandover } = await import('../lib/telegram/state/handover.mjs');
    const version = await getVersion();
    const health = () => {
      if (!process.connected || isShuttingDown) return;
      process.send({ type: 'health', version, lastPoll, dispatch: (instanceState.isDraining() || !instanceState.isIntakePaused()) && (delegation.remoteOnly ? 'remote' : queue.isRunning && Boolean(queue.executeCallback)), monitoring: Boolean(sessionMonitoringTimer), active: getActiveSessionCount(false) });
    };
    health();
    setInterval(health, 2000).unref();
    const busy = () => isShuttingDown || monitoringBusy() || queue.processing.size || launchingUrls.size || otherDirectLaunches || handlerWatchdog.getStats().running || getBackgroundTaskStats().running;
    process.on('message', async message => {
      if (message !== 'handover') return;
      if (!(await checkpointHandover({ busy, instanceState, sessionStore, getActiveSessions })) || busy()) {
        if (process.connected) process.send({ type: 'busy' });
        return;
      }
      void stopBot('SIGTERM').finally(() => {
        if (process.connected) process.disconnect();
      });
    });
    process.once('disconnect', () => {
      if (!isShuttingDown) void stopBot('SIGTERM');
    });
  }
  if (VERBOSE) await logPollingStartupDiagnostics(bot);
}

// Start completion polling before entering Telegraf long polling. The active
// session map is empty until commands are received, but bot.launch() may stay
// pending while polling is active.
if (!supervised) startSessionMonitoringOnce();
launchBotWithRetry(
  bot,
  {
    allowedUpdates: TELEGRAM_ROUTING_UPDATES,
    dropPendingUpdates: false, // Checkpoint and revalidate retained updates on reconnect.
  },
  {
    verbose: VERBOSE,
    signal: launchAbortController.signal,
    onLaunch: onBotLaunched,
  }
)
  .then(() => {
    if (!isShuttingDown && VERBOSE) console.log('[VERBOSE] Bot launch promise resolved');
  })
  .catch(error => {
    if (isShuttingDown) return;
    console.error('❌ Failed to start bot:', error);
    console.error('Error details:', {
      message: error.message,
      code: error.code,
      stack: error.stack?.split('\n').slice(0, 5).join('\n'),
    });
    if (VERBOSE) {
      console.error('[VERBOSE] Full error:', error);
    }
    process.exit(1);
  });

// Helper to stop solve queue gracefully on shutdown (see issue #1083)
const stopSolveQueue = () => {
  try {
    getSolveQueue({ verbose: VERBOSE }).stop();
  } catch {
    /* ignore errors during shutdown */
  }
};
// Issue #1927: record the shutdown (with a timestamp) so the log shows the bot
// stopped cleanly — the ABSENCE of this line before the next startup is how a
// later analysis tells an orderly stop apart from a hard kill. The handler lives
// in lib/telegram/state/lifecycle.mjs; the timer/flag mutations stay here via the closures
// (issue #1240: still abort the retry loop on the way out).
const handleShutdownSignal = createShutdownHandler({
  logger: botLogger,
  getActiveSessionCount,
  verbose: VERBOSE,
  bot,
  onShutdown: () => {
    isShuttingDown = true;
  },
  cleanup: () => {
    launchAbortController.abort();
    if (sessionMonitoringTimer) clearInterval(sessionMonitoringTimer);
    formalAiMaintenance?.stop();
    routerMaintenance?.stop();
    mergedPullRequestSweeper?.stop();
    heartbeat.stop();
    stopSolveQueue();
    return instanceState?.stop(); // #4143: queued tasks stay for the next instance
  },
});
const stopBot = signal => {
  if (isShuttingDown) return;
  return handleShutdownSignal(signal).catch(error => console.error(`[telegram-bot] Could not stop polling: ${error.message}`));
};

process.once('SIGINT', () => {
  console.log('\n🛑 Received SIGINT (Ctrl+C), stopping bot...');
  stopBot('SIGINT');
});
process.once('SIGTERM', () => {
  console.log('\n🛑 Received SIGTERM, stopping bot... (Check system logs: journalctl -u <service> or dmesg)');
  stopBot('SIGTERM');
});
// Log and session-event writes are asynchronous; whatever is still queued when
// the process exits (shutdown event, a crash report) is written synchronously.
process.once('exit', () => {
  sessionStore.flushSync(); // hive-sync-ok: exit handler, the event loop is gone
  rootLogger?.flushSync(); // hive-sync-ok: exit handler
  botLogger.flushSync(); // hive-sync-ok: exit handler, the event loop is gone
});
