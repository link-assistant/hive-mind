import { observeLaunch, launchSession, matchesIsolationLaunch, unconfirmedLaunch } from '../launch-receipt.mjs';
import { gateRecorder } from '../isolation.mjs';
import { failedLaunchDetails, startupEvidence } from '../../cli/tasks/launch-failure.mjs';
import { DEFAULT_TOOL } from '../../agents/default-tool.mjs';
import { spawn } from 'child_process';
import { describeChildExit } from '../../runtime/child-exit.mjs';
import { promisify } from 'util';
import { exec as execCallback } from 'child_process';
import { formatFailedLaunchMessage as defaultFormatFailedLaunchMessage } from '../../logging/work-session-formatting.mjs';
import { updateProgress } from '../progress.mjs';
import { selectContainerResourceLimitsForBackend } from '../../docker/container-resource-limits.mjs';
import { markLaunchCompleted, markLaunchPending } from '../../sessions/monitor/launch-state.mjs';
import { parseScreenExitMarkerPath } from '../../cli/start-screen-exit-marker.mjs';
import { formatLaunchedFixMessage } from '../../cli/fix/progress.mjs';
import { escapeMarkdown } from './telegram-markdown.mjs';

const exec = promisify(execCallback);

let deprecationWarned = false;
function warnStartScreenDeprecated() {
  if (deprecationWarned) return;
  if (process.env.HIVE_MIND_SUPPRESS_DEPRECATIONS === '1') return;
  deprecationWarned = true;
  console.warn('⚠️  executeStartScreen is deprecated; prefer the `--isolated screen` workflow exposed by hive/solve directly. Set HIVE_MIND_SUPPRESS_DEPRECATIONS=1 to silence this warning.');
}

async function findStartScreenCommand() {
  try {
    const { stdout } = await exec('which start-screen');
    return stdout.trim();
  } catch {
    return null;
  }
}

function executeWithCommand(startScreenCmd, command, args, verbose = false) {
  return new Promise(resolve => {
    const allArgs = [command, ...args];

    if (verbose) {
      console.log(`[VERBOSE] Executing: ${startScreenCmd} ${allArgs.join(' ')}`);
    } else {
      console.log(`Executing: ${startScreenCmd} ${allArgs.join(' ')}`);
    }

    const child = spawn(startScreenCmd, allArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      env: process.env,
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', data => {
      stdout += data.toString();
    });

    child.stderr.on('data', data => {
      stderr += data.toString();
    });

    child.on('error', error => {
      resolve({
        success: false,
        output: stdout,
        error: error.message,
      });
    });

    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve({
          success: true,
          output: stdout,
        });
      } else {
        resolve({
          success: false,
          output: stdout,
          // Issue #2135: name the signal, so an out-of-memory abort is not
          // reported as "code null".
          error: stderr || describeChildExit({ command: 'Command', code, signal }),
        });
      }
    });
  });
}

/**
 * Build the executeAndUpdateMessage function used by /solve and /hive in
 * telegram-bot.mjs. The original function captures ~10 module-level closures
 * (resolveIsolation, ISOLATION_BACKEND, isolationRunner, VERBOSE, executeStartScreen,
 * trackSession, AUTO_WATCH_MESSAGE, startAutoTerminalWatchForSession, bot,
 * formatExecutingWorkSessionMessage); the factory pattern lets us extract the
 * function while still keeping all those handles available without making them
 * module-global elsewhere. Splitting this out keeps telegram-bot.mjs under the
 * 1500-line cap (issues #1141, #1730, #594).
 *
 * @param {Object} deps - Dependencies captured at bot startup time.
 * @param {Function} deps.resolveIsolation
 * @param {string|null} deps.ISOLATION_BACKEND
 * @param {Object} deps.isolationRunner
 * @param {boolean} deps.VERBOSE
 * @param {Function} deps.executeStartScreen
 * @param {Function} deps.trackSession
 * @param {Function} [deps.recordLaunchFailure] - Keep failed attempts in the queue history
 * @param {boolean} deps.AUTO_WATCH_MESSAGE
 * @param {Function} deps.startAutoTerminalWatchForSession
 * @param {Object} deps.bot
 * @param {Function} deps.formatExecutingWorkSessionMessage
 * @returns {Function} executeAndUpdateMessage(ctx, startingMessage, commandName, args, infoBlock, perCommandIsolation, tool, urlContext, sessionExtras)
 */
export function buildExecuteAndUpdateMessage(deps) {
  const { resolveIsolation, ISOLATION_BACKEND, isolationRunner, CONTAINER_RESOURCE_LIMITS = null, VERBOSE, executeStartScreen, trackSession, untrackSession, recordLaunchFailure, AUTO_WATCH_MESSAGE, startAutoTerminalWatchForSession, bot, formatExecutingWorkSessionMessage, formatStartingWorkSessionMessage, formatFailedLaunchMessage = defaultFormatFailedLaunchMessage } = deps;
  return async function executeAndUpdateMessage(ctx, startingMessage, commandName, args, infoBlock, perCommandIsolation = null, tool = DEFAULT_TOOL, urlContext = null, { showLimits = false, limitsAtStart = null, locale = null, commandAlias = null } = {}) {
    const messageThreadId = startingMessage.message_thread_id ?? ctx.message?.message_thread_id ?? null;
    const safeEdit = async text => {
      await updateProgress(ctx, startingMessage, text, { verbose: VERBOSE, ...(messageThreadId != null && { message_thread_id: messageThreadId }) }, { taskCard: true });
      if (sessionInfo && startingMessage.message_id) sessionInfo.messageId = startingMessage.message_id;
    };
    const requesterUserId = ctx.from?.id ?? null; // Issue #1688: suppress duplicate /subscribe DM
    // #1927 review follow-up: persist the full args so a killed /solve can be
    //   resumed with its exact original invocation + `--resume <lastSessionId>`.
    const baseSessionInfo = { chatId: ctx.chat.id, messageId: startingMessage.message_id, ...(ctx.message?.message_id && { replyToMessageId: ctx.message.message_id }), ...(ctx.message?.business_connection_id && { businessConnectionId: ctx.message.business_connection_id }), messageThreadId, startTime: new Date(), url: args[0], command: commandName, commandAlias, tool, infoBlock, urlContext, requesterUserId, showLimits, limitsAtStart, locale, args: Array.isArray(args) ? [...args] : undefined }; // #594: showLimits/limitsAtStart
    const iso = await resolveIsolation(perCommandIsolation, ISOLATION_BACKEND, isolationRunner, VERBOSE);
    let result, sessionInfo;
    let session = iso ? iso.runner.generateSessionId() : null;
    if ((await ctx.intake?.reserveDirect?.(session)) === false) return;
    if (iso) {
      // Issue #1946: the isolation session UUID is generated locally, *before*
      // start-command launches the (potentially multi-GB, slow) container. Show
      // the UUID + isolation backend and track the session immediately so it is
      // addressable by /watch, /log and /status during the whole startup window
      // instead of only after the blocking launch returns. start-command runs the
      // container detached, so the await below does not block other bot commands.
      VERBOSE && console.log(`[VERBOSE] Using isolation (${iso.backend}), session: ${session}`);
      // Issue #3209: while the launch is pending (image pull, sidecar start)
      // neither `$ --status` nor the backend knows the session; the monitor
      // must read that as "still launching", not as "finished".
      sessionInfo = markLaunchPending({ ...baseSessionInfo, privateCodex: tool === 'codex' && iso.backend === 'docker', launchOwned: true, isolationBackend: iso.backend, sessionId: session });
      trackSession(session, sessionInfo, VERBOSE);
      await safeEdit(formatStartingWorkSessionMessage({ sessionName: session, isolationBackend: iso.backend, infoBlock, locale }) + (tool === 'codex' && iso.backend === 'docker' ? escapeMarkdown(sessionInfo.privateCodex ? '\nPreparing private Codex data...' : '\nCopying Codex data...') : ''));
      try {
        result = await observeLaunch(() => iso.runner.executeWithIsolation(commandName, args, { backend: iso.backend, sessionId: session, requesterUserId, controllerLaunch: true, privateCodex: sessionInfo.privateCodex, tool, verbose: VERBOSE, signal: deps.signal, recordGate: gateRecorder(deps.sessionStore, session, sessionInfo), stopPending: () => Boolean(sessionInfo.stopPending || sessionInfo.stopDeliveredAt), containerResourceLimits: selectContainerResourceLimitsForBackend(iso.backend, CONTAINER_RESOURCE_LIMITS) }), VERBOSE);
      } finally {
        delete sessionInfo.launchOwned;
      }
      if (!matchesIsolationLaunch(result, session)) return safeEdit(escapeMarkdown(unconfirmedLaunch));
      if (result.success && sessionInfo) {
        if (result.launchGate) sessionInfo.launchGate = result.launchGate;
        if (result.startupTimings) sessionInfo.startup = startupEvidence({ timings: result.startupTimings });
        markLaunchCompleted(sessionInfo);
        if (Number.isFinite(result.containerFilesystemStartBytes)) sessionInfo.containerFilesystemStartBytes = result.containerFilesystemStartBytes;
        if (result.containerResourceLimits) sessionInfo.containerResourceLimits = result.containerResourceLimits;
        // Issue #2154: `$ --list` identifies executions by start-command's own
        // UUID, not by the session name the bot shows. Keep both on the session
        // so the two views can be joined — in the reply, in the structured log
        // and in the durable snapshot after a restart.
        if (result.executionUuid) sessionInfo.executionUuid = result.executionUuid;
        trackSession(session, sessionInfo, VERBOSE);
      }
      if (!result.success) {
        // The launch never produced a live container — drop the optimistic
        // tracking so a phantom session is not monitored or resumed.
        // Issue #2154: the untracking used to be the *only* trace of the
        // failure anywhere outside Telegram. Record the UUID, the backend and
        // the reason first, so the bot log explains why a session that was
        // announced a second ago is gone and absent from `--list`.
        const launchError = result.error || result.output || 'unknown error';
        console.error(`[telegram-bot] ${commandName} session ${session} was not launched (isolation=${iso.backend}, tool=${tool}): ${launchError}`);
        // The reason also goes into the structured `session_untracked` event, so
        // the timestamped log explains the disappearance on its own.
        if (typeof untrackSession === 'function') untrackSession(session, VERBOSE, failedLaunchDetails(result, launchError));
        recordLaunchFailure?.({ sessionName: session, ...(result.executionUuid && { executionUuid: result.executionUuid }), url: sessionInfo.url, tool, error: launchError });
        sessionInfo = undefined;
      }
    } else {
      result = await observeLaunch(() => executeStartScreen(commandName, args), VERBOSE);
      session = launchSession(result, commandName);
      if (!session && result?.success !== false) return safeEdit(escapeMarkdown(unconfirmedLaunch));
      // Issue #1586: screen stays alive via `exec bash`, so `screen -ls` cannot see the end of the work. Issue #3215: start-screen records the exit status in a marker file the monitor reads; an older start-screen without it falls back to the 10 min expiry.
      if (session) {
        const exitMarkerPath = parseScreenExitMarkerPath(result.output, session);
        sessionInfo = exitMarkerPath ? { ...baseSessionInfo, exitMarkerPath } : baseSessionInfo;
        trackSession(session, sessionInfo, VERBOSE);
      }
    }
    try {
      if (result.success) await ctx.intake?.launch?.(session, result.executionUuid);
      else await ctx.intake?.finish?.('failed', result);
    } catch (error) {
      // Keep the reservation for reconciliation even if the journal is full.
      console.error('[intake] Direct launch receipt could not be updated. Reconcile before retry.', error.code || error.name);
    }
    if (result.warning) return safeEdit(`⚠️  ${escapeMarkdown(result.warning)}`);
    if (result.success) {
      // Issue #3505: a launched /fix first creates its issue and waits for
      // CI/CD; the session monitor shows "Executing" once the task starts.
      if (commandName === 'fix') await safeEdit(formatLaunchedFixMessage({ sessionName: session, sessionInfo: { ...sessionInfo, executionUuid: result.executionUuid || null, isolationBackend: iso?.backend || null, infoBlock: sessionInfo?.infoBlock || infoBlock }, locale }));
      else await safeEdit(formatExecutingWorkSessionMessage({ sessionName: session, executionUuid: result.executionUuid || null, isolationBackend: iso?.backend || null, infoBlock, locale }));
      if (AUTO_WATCH_MESSAGE && commandName === 'solve' && sessionInfo?.isolationBackend) await startAutoTerminalWatchForSession({ bot, ctx, sessionId: session, sessionInfo, verbose: VERBOSE });
    } else {
      // Issue #2154: keep the session UUID in the failure reply. It is the only
      // handle the operator has on the attempt, and this edit replaces the
      // "🔄 Starting..." message that used to carry it.
      if (!iso) console.error(`[telegram-bot] ${commandName} command failed to start (no isolation, tool=${tool}): ${result.error || result.output || 'unknown error'}`);
      await safeEdit(formatFailedLaunchMessage({ commandName, executionUuid: result.executionUuid, sessionName: iso ? session : null, isolationBackend: iso?.backend || null, infoBlock, error: result.error || result.output, locale, listedInQueue: Boolean(iso && recordLaunchFailure) }));
    }
  };
}

export async function executeStartScreen(command, args, options = {}) {
  const { verbose = false } = options;

  warnStartScreenDeprecated();

  try {
    const whichPath = await findStartScreenCommand();

    if (!whichPath) {
      const warningMsg = '⚠️  WARNING: start-screen command not found in PATH\n' + 'Please ensure @link-assistant/hive-mind is properly installed\n' + 'You may need to run: npm install -g @link-assistant/hive-mind';
      console.warn(warningMsg);

      return {
        success: false,
        warning: warningMsg,
        error: 'start-screen command not found in PATH',
      };
    }

    if (verbose) {
      console.log(`[VERBOSE] Found start-screen at: ${whichPath}`);
    }

    const { withDispatch } = await import('../../queue/dispatch.mjs');
    const { randomUUID } = await import('node:crypto');
    return await withDispatch({ backend: 'screen', sessionId: 'screen-' + randomUUID() }, () => executeWithCommand(whichPath, command, args, verbose));
  } catch (error) {
    if (error.capacity) {
      const { preparationFailure } = await import('../../docker/isolation/start-gate.mjs');
      return { success: false, capacity: true, preparation: preparationFailure('mounts', error, true), error: error.message };
    }
    console.error('Error executing start-screen:', error);
    return {
      success: false,
      output: '',
      error: error.message,
    };
  }
}
