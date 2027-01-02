import { optionEnd } from '../cli/argument-normalization.mjs';
import { observeLaunch, matchesIsolationLaunch } from './launch-receipt.mjs';
import { taskOperation } from '../sessions/task-operation.mjs';
import { failedLaunchDetails, startupEvidence } from '../cli/tasks/launch-failure.mjs';
/**
 * Per-command isolation support for Telegram bot commands.
 *
 * Extracts --isolation <backend> from user args in /solve and /hive commands,
 * so it can be used for execution isolation (via $ CLI from start-command)
 * instead of being forwarded to solve/hive as an unknown argument.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1534
 * @see https://github.com/link-assistant/hive-mind/pull/390
 */

import { selectContainerResourceLimitsForBackend } from '../docker/container-resource-limits.mjs';

const VALID_ISOLATION_BACKENDS = ['screen', 'tmux', 'docker'];

/**
 * Extract --isolation <backend> from args array.
 * Returns { backend: string|null, filteredArgs: string[] }.
 * The --isolation flag is a per-command execution option (not a solve/hive option),
 * so it must be stripped before passing args to solve/hive validation and execution.
 */
export function extractIsolationFromArgs(args) {
  const filteredArgs = [];
  let backend = null;
  const end = optionEnd(args);
  for (let i = 0; i < end; i++) {
    if (args[i] === '--isolation' && i + 1 < end) {
      backend = args[i + 1].trim().toLowerCase();
      i++; // Skip the value
    } else if (args[i].startsWith('--isolation=')) {
      backend = args[i].substring('--isolation='.length).trim().toLowerCase();
    } else {
      filteredArgs.push(args[i]);
    }
  }
  return { backend, filteredArgs: filteredArgs.concat(args.slice(end)) };
}

/**
 * Validate an isolation backend value.
 * @param {string} backend
 * @returns {boolean}
 */
export function isValidPerCommandIsolation(backend) {
  return VALID_ISOLATION_BACKENDS.includes(backend);
}

/**
 * Get the effective isolation backend and runner for a command execution.
 * Per-command isolation takes precedence over bot-level ISOLATION_BACKEND.
 *
 * @param {string|null} perCommandIsolation - Per-command --isolation value from user args
 * @param {string} botIsolationBackend - Bot-level ISOLATION_BACKEND
 * @param {object|null} botIsolationRunner - Bot-level isolation runner module
 * @param {boolean} verbose - Enable verbose logging
 * @returns {Promise<{backend: string, runner: object}|null>}
 */
export async function resolveIsolation(perCommandIsolation, botIsolationBackend, botIsolationRunner, verbose = false) {
  const effectiveBackend = perCommandIsolation || botIsolationBackend;
  if (!effectiveBackend) return null;

  let runner = botIsolationRunner;
  if (!runner) {
    try {
      runner = await import('../docker/isolation/index.mjs');
      if (verbose) console.log('[VERBOSE] Dynamically imported isolation-runner for per-command isolation');
    } catch (e) {
      throw new Error('Could not load the requested isolation backend', { cause: e });
    }
  }

  return { backend: effectiveBackend, runner };
}

/**
 * Create a queue execute callback that supports per-command isolation.
 * Falls back to the provided fallback callback when no isolation is active.
 */
export function createIsolationAwareQueueCallback(botIsolationBackend, botIsolationRunner, trackSession, fallbackCallback, verbose, containerResourceLimits = null, untrackSession = null, { signal, onLaunching, onLaunched, sessionStore } = {}) {
  return async item => {
    item.beforeLaunch = () => true;
    item.identifying = true;
    const iso = await resolveIsolation(item.perCommandIsolation, botIsolationBackend, botIsolationRunner, verbose);
    if (item.shutdownInterrupted || item.status === 'cancelled') return { cancelled: true };
    if (iso) {
      const sid = iso.runner.generateSessionId();
      const tool = item.tool || 'claude';
      item.sessionName = sid;
      await item.ctx?.intake?.identify?.(sid);
      delete item.identifying;
      if (item.shutdownInterrupted || item.status === 'cancelled') return { cancelled: true };
      const info = {
        chatId: item.ctx?.chat?.id,
        ...(item.ctx?.message?.message_id && { replyToMessageId: item.ctx.message.message_id }),
        messageId: item.messageInfo?.messageId,
        ...(item.ctx?.message?.business_connection_id && { businessConnectionId: item.ctx.message.business_connection_id }),
        messageThreadId: item.messageInfo?.messageThreadId ?? item.ctx?.message?.message_thread_id ?? null,
        startTime: new Date(),
        launchPending: true,
        launchOwned: true,
        queueItemId: item.id,
        launchAttempt: (item.launchHistory?.length || 0) + 1,
        url: item.url,
        operation: taskOperation(item),
        command: item.command || 'solve',
        commandAlias: item.commandAlias || null,
        isolationBackend: iso.backend,
        sessionId: sid,
        tool,
        infoBlock: item.infoBlock,
        args: item.args?.slice(),
        urlContext: item.urlContext || null,
        ...(item.urlContext?.resolvedIssueUrl && { resolvedIssueUrl: item.urlContext.resolvedIssueUrl }),
        requesterUserId: item.requesterUserId ?? item.ctx?.from?.id ?? null,
        privateCodex: tool === 'codex' && iso.backend === 'docker',
        locale: item.locale,
        showLimits: item.showLimits,
        limitsAtStart: item.limitsAtStart,
      };
      if (untrackSession) trackSession(sid, info, verbose);
      item.beforeLaunch = () => {
        if (info.stopPending || info.stopDeliveredAt || info.executionUuid || info.launchGate) return false;
        untrackSession?.(sid, verbose, { interrupted: true, reason: 'Bot shutdown before dispatch' });
        return true;
      };
      const onDispatch = () => {
        delete item.beforeLaunch;
        return !item.shutdownInterrupted && !signal?.aborted;
      };
      let r;
      try {
        await onLaunching?.(item, sid, info);
        if (item.shutdownInterrupted) return { cancelled: true };
        // Only the native runner promises the synchronous pre-spawn fence.
        if (!iso.runner.supportsDispatchFence) delete item.beforeLaunch;
        r = await observeLaunch(() => iso.runner.executeWithIsolation(item.command || 'solve', item.args, { backend: iso.backend, sessionId: sid, requesterUserId: info.requesterUserId, controllerLaunch: true, privateCodex: info.privateCodex, tool, verbose, signal, onDispatch, recordGate: gateRecorder(sessionStore, sid, info), stopPending: () => Boolean(info.stopPending || info.stopDeliveredAt), containerResourceLimits: selectContainerResourceLimitsForBackend(iso.backend, containerResourceLimits) }), verbose);
      } finally {
        delete item.beforeLaunch;
        delete info.launchOwned;
      }
      if (item.shutdownInterrupted) return { cancelled: true };
      if (!matchesIsolationLaunch(r, sid)) return { sessionId: sid, isolationBackend: iso.backend };
      if (!r.success) untrackSession?.(sid, verbose, failedLaunchDetails(r, r.error || 'Launch failed'));
      if (r.success) {
        delete info.launchPending;
        info.launchedAt = new Date().toISOString();
        if (r.launchGate) info.launchGate = r.launchGate;
        if (r.startupTimings) info.startup = startupEvidence({ timings: r.startupTimings });
        if (r.executionUuid) info.executionUuid = r.executionUuid;
        info.containerFilesystemStartBytes = Number.isFinite(r.containerFilesystemStartBytes) ? r.containerFilesystemStartBytes : null;
        info.containerResourceLimits = r.containerResourceLimits || null;
        trackSession(sid, info, verbose);
        await onLaunched?.(item, sid, info);
      }
      return { ...r, stopRequested: Boolean(info.stopPending || info.stopDeliveredAt), cancelled: Boolean(signal?.aborted || info.stopPending || info.stopDeliveredAt), sessionId: sid, isolationBackend: iso.backend, output: r.output || `session: ${sid}` };
    }
    delete item.identifying;
    delete item.beforeLaunch;
    return fallbackCallback(item);
  };
}

export function gateRecorder(store, name, info) {
  if (!store) return undefined;
  return async (gate, timings, uuid) => {
    info.launchGate = gate;
    info.startup = startupEvidence({ timings });
    if (uuid) info.executionUuid = uuid;
    return store.persist(name, info, { confirm: true });
  };
}
