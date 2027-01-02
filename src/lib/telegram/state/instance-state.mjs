import { restoredRetryReason } from '../../queue/launch-retry.mjs';
import { escapeMarkdown } from '../messages/telegram-markdown.mjs';
import { pendingCompletion } from '../../sessions/monitor/launch-state.mjs';
/* eslint-disable no-await-in-loop -- restored tasks are enqueued in their original order */
/**
 * Publish what a running hive-telegram-bot instance is doing into the durable
 * bot state (issue #4143), and read operator requests (drain) back from it.
 *
 * Every `intervalMs` the publisher snapshots the solve queue (queued, waiting,
 * waiting-for-tasks and starting items) and the tracked work sessions
 * (isolated or not), plus the /subscribe list. It writes the state only when
 * that snapshot changed, the intake request changed, or the heartbeat is due,
 * so an idle bot touches the store once a minute.
 *
 * The intake section belongs to the operator: `hive-telegram-bot --drain`
 * sets it to `draining`, the publisher picks that up on its next tick,
 * acknowledges it, and from then on `isDraining()` makes the bot reject new
 * tasks and keeps the queue consumer from starting queued ones. Running tasks
 * finish normally; queued ones stay in the state for the next instance, which
 * restores them (`restoreQueuedTasks`) and edits their Telegram messages as
 * the queue moves.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/4143
 */

import { taskOperation } from '../../sessions/task-operation.mjs';
import { resourceHealth } from '../../resources/health.mjs';
import { previousSamples, sampleHealth, sampleHistory } from '../../limits/sample-health.mjs';
import { probeHealth } from '../../runtime/probe-deadline.mjs';
import { randomUUID } from 'node:crypto';

import { cloneState, createBotStateStore } from './state-store.mjs';
import { resolveBotStateMigrationTarget } from './state-migrations.mjs';
import { isAwaitedTaskUrl } from '../messages/telegram-after-command.mjs';
import { createItemTarget, createSessionTarget } from '../solve/dependencies.mjs';
import { currentLockOwner } from '../../runtime/state-lock.mjs';

export const DEFAULT_STATE_PUBLISH_INTERVAL_MS = 5000;
export const DEFAULT_STATE_HEARTBEAT_MS = 60000;
export const RESTORABLE_TASK_STATUSES = Object.freeze(['queued', 'waiting']);
// Fields that change on every queue tick (resource percentages) and alone do not justify a write.
const VOLATILE_TASK_FIELDS = ['waitingReason'];

const toIso = value => {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/** Durable form of a solve queue item. */
export function queueItemToTask(item, { dependency = null, tracker = null } = {}) {
  return {
    source: 'queue',
    status: item.status,
    url: item.url,
    tool: item.tool,
    operation: taskOperation(item),
    command: item.command || 'solve',
    commandAlias: item.commandAlias || undefined,
    isolation: item.perCommandIsolation || undefined,
    sessionName: item.sessionName || undefined,
    ...(item.shutdownInterrupted && { shutdownInterrupted: true, interruptedReservation: item.interruptedReservation }),
    args: Array.isArray(item.args) ? item.args.map(String) : undefined,
    requester: typeof item.requester === 'string' ? item.requester : undefined,
    requesterUserId: item.requesterUserId ?? undefined,
    chatId: item.messageInfo?.chatId ?? item.ctx?.chat?.id ?? undefined,
    ...(item.ctx?.message?.message_id && { replyToMessageId: item.ctx.message.message_id }),
    messageId: item.messageInfo?.messageId ?? undefined,
    ...(item.ctx?.message?.business_connection_id && { businessConnectionId: item.ctx.message.business_connection_id }),
    messageThreadId: item.messageInfo?.messageThreadId ?? item.ctx?.message?.message_thread_id ?? undefined,
    locale: item.locale || undefined,
    infoBlock: item.infoBlock || undefined,
    showLimits: item.showLimits === true ? true : undefined,
    limitsAtStart: item.limitsAtStart || undefined,
    urlContext: item.urlContext || undefined,
    createdAt: toIso(item.createdAt),
    startedAt: toIso(item.startedAt),
    nextAttemptAt: item.nextAttemptAt || undefined,
    launchHistory: item.launchHistory,
    waitingReason: item.waitingReason || undefined,
    dependencyMode: dependency ? dependency.mode : undefined,
    waitsFor: dependency?.targets.map(target => {
      const result = tracker?.getTargetState?.(target);
      const outcome = result?.state === 'finished' ? { succeeded: result.succeeded, detail: result.detail } : target.outcome || undefined;
      return { type: target.type, itemId: target.item?.id, url: target.url || undefined, label: target.label || undefined, names: [...(tracker?.targetNames?.(target) ?? target.names ?? [])], mode: target.mode, outcome, missingSince: target.missingSince ?? undefined };
    }),
  };
}

/** Durable form of a tracked work session (screen or isolated). */
import { executionView } from '../../sessions/execution-view.mjs';
import { currentProgress } from '../../sessions/current-progress.mjs';
export function sessionToTask(sessionName, info = {}) {
  const progress = currentProgress(info);
  return {
    source: 'session',
    status: info.launchPending ? 'starting' : info.terminalObservation?.database === 'finalizing' ? 'merging' : ['waiting', 'unconfirmed', 'quarantined'].includes(info.terminalObservation?.database) ? 'waiting-for-merge' : info.terminalObservation?.database === 'settled' ? 'settled' : info.explicitResumePending ? 'resuming' : info.completionStatus || (pendingCompletion(info) ? 'cleanup' : info.pausedAt || info.paused ? 'paused' : progress.phase === 'recovering' ? 'resuming' : 'running'),
    url: info.url || undefined,
    resolvedIssueUrl: info.resolvedIssueUrl || undefined,
    tool: info.tool || undefined,
    operation: taskOperation(info),
    command: info.command || undefined,
    commandAlias: info.commandAlias || undefined,
    isolation: info.isolationBackend || 'none',
    sessionName,
    executionUuid: info.executionUuid,
    queueItemId: info.queueItemId,
    launchAttempt: info.launchAttempt,
    startup: info.startup,
    stopPending: info.stopPending || info.stopRequestedByUser ? 'yes' : undefined,
    completionDelivery: info.completionDelivery,
    phase: progress.phase,
    phaseAt: progress.at,
    phaseReason: progress.reason,
    provider: progress.provider,
    lastSuccessfulProbe: progress.lastSuccessfulProbe,
    timezone: progress.timezone,
    outstanding: progress.outstanding,
    remaining: progress.remaining,
    merged: progress.merged,
    total: progress.total,
    deadline: progress.deadline,
    waitSince: progress.since,
    resetAt: progress.resetAt,
    nextCheck: progress.nextCheck,
    recoveryAttempts: info.killRecoveryAttempts,
    memoryBytes: info.containerResourceLimits?.memoryBytes,
    capacityBytes: info.containerResourceLimits?.capacityBytes,
    memoryPolicy: info.containerResourceLimits?.requested?.memoryPolicy || (info.containerResourceLimits?.memoryBytes ? { source: 'explicit' } : undefined),
    deliveredAt: progress.deliveredAt,
    recoveryVolumes: info.recoveryVolumes,
    recoveryMemory: info.recoveryMemory,
    githubDelivery: info.githubDelivery,
    lastExecutionAt: info.lastExecutionAt,
    sessionId: info.sessionId || undefined,
    requesterUserId: info.requesterUserId ?? undefined,
    chatId: info.chatId ?? undefined,
    messageId: info.messageId ?? undefined,
    ...(info.replyToMessageId && { replyToMessageId: info.replyToMessageId }),
    ...(info.businessConnectionId && { businessConnectionId: info.businessConnectionId }),
    messageThreadId: info.messageThreadId ?? undefined,
    locale: info.locale || undefined,
    startedAt: toIso(info.launchedAt || info.startTime),
  };
}

/** Every task the instance knows about, keyed by queue item id or session name. */
export function snapshotTasks({ queue = null, sessions = [] } = {}) {
  const tasks = {};
  const visible = Array.from(sessions).filter(({ sessionInfo: info = {} }) => !info.retainedForResume || info.explicitResumePending);
  const tracked = new Set(visible.map(session => session.sessionName));
  for (const { sessionName, sessionInfo = {} } of executionView(visible)) {
    tasks[sessionName] = sessionToTask(sessionName, sessionInfo);
  }
  if (!queue) return tasks;
  // A retry can move to the front even when it was created later.
  for (const items of Object.values(queue.queues || {})) {
    for (const [index, item] of items.entries()) tasks[item.id] = { ...queueItemToTask(item), position: index + 1 };
  }
  for (const item of queue.processing?.values?.() || []) if (!item.sessionName || !tracked.has(item.sessionName)) tasks[item.id] = queueItemToTask(item);
  for (const entry of queue.dependencies?.entries || []) tasks[entry.item.id] = queueItemToTask(entry.item, { dependency: entry, tracker: queue.dependencies });
  return tasks;
}

export function snapshotSubscribers(list = []) {
  const subscribers = {};
  for (const { userId, username, firstName, subscribedAt, sourceChatId } of list) subscribers[String(userId)] = { userId, username: username || undefined, firstName: firstName || undefined, subscribedAt: toIso(subscribedAt), sourceChatId: sourceChatId ?? undefined };
  return subscribers;
}

const signatureOf = (tasks, subscribers, stoppedChats, launching) =>
  JSON.stringify({
    tasks: Object.fromEntries(Object.entries(tasks).map(([id, task]) => [id, Object.fromEntries(Object.entries(task).filter(([key, value]) => value !== undefined && !VOLATILE_TASK_FIELDS.includes(key)))])),
    subscribers,
    stoppedChats,
    launching,
  });

function orderRestoreEntries(tasks) {
  const entries = Object.entries(tasks)
    .filter(([, task]) => task?.source === 'queue')
    .sort(([, a], [, b]) => (a.position ?? Infinity) - (b.position ?? Infinity) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const pending = new Map(entries);
  const ordered = [];
  for (const [id] of entries) {
    const stack = [[id]];
    while (stack.length) {
      const [itemId, visited] = stack.pop();
      if (visited) {
        ordered.push([itemId, visited]);
        continue;
      }
      const task = pending.get(itemId);
      if (!task) continue;
      pending.delete(itemId);
      stack.push([itemId, task]);
      // Tasks created in the same millisecond can sort in either order after decoding.
      for (const target of Array.isArray(task.waitsFor) ? task.waitsFor.toReversed() : []) if (target.type === 'item') stack.push([target.itemId]);
    }
  }
  return ordered;
}

/**
 * Re-enqueue the queued tasks of a previous instance. Tasks that were already
 * starting are not restored: their launch may have gone through.
 * @returns {Promise<{restored: object[], skipped: Array<{id: string, reason: string}>}>}
 */
export async function restoreQueuedTasks({ tasks = {}, queue, telegram, strict = false, isUrlActive = async () => false, log = () => {} }) {
  const entries = orderRestoreEntries(tasks);
  if (strict) {
    // Validate the complete pending queue before changing any intake receipts.
    for (const [, task] of entries) {
      if (['starting', 'started', 'failed', 'cancelled'].includes(task.status)) continue;
      if (!RESTORABLE_TASK_STATUSES.includes(task.status) || !task.url || !Array.isArray(task.args)) throw new Error('Cannot restore queued task from incompatible state');
    }
  }
  await telegram?.reconcileReceipts?.(tasks);
  const restored = [];
  const skipped = [];
  const byId = new Map();
  for (const [id, task] of entries) {
    if (!RESTORABLE_TASK_STATUSES.includes(task.status)) {
      skipped.push({ id, reason: `status ${task.status}` });
      continue;
    }
    if (!task.url || !Array.isArray(task.args)) {
      skipped.push({ id, reason: 'no url or args' });
      continue;
    }
    const targets = Array.isArray(task.waitsFor)
      ? task.waitsFor.map(target => {
          const item = target.type === 'item' ? byId.get(target.itemId) : null;
          const original = tasks[target.itemId];
          const names = [...(target.names || []), original?.sessionName];
          const restoredTarget = item ? createItemTarget(item, target.label) : createSessionTarget({ names, url: target.url || original?.url, label: target.label });
          if (item) for (const name of names.filter(Boolean)) restoredTarget.names.add(name);
          restoredTarget.mode = target.mode;
          restoredTarget.outcome = target.outcome ?? null;
          restoredTarget.missingSince = target.missingSince ?? null;
          return restoredTarget;
        })
      : [];
    const operation = taskOperation(task);
    const conflict = queue.findLaunchConflict ? queue.findLaunchConflict(task.url, targets, operation) : queue.findByUrl?.(task.url, operation);
    const active = conflict || (!isAwaitedTaskUrl(targets, task.url) && (await isUrlActive(task.url, operation)));
    if (active && (typeof active.isActive !== 'boolean' || active.isActive)) {
      skipped.push({ id, reason: 'already queued or running' });
      continue;
    }
    const receipt = await telegram?.restoreReceipt?.(id, task);
    if (receipt === false || (task.interruptedReservation && !receipt)) {
      skipped.push({ id, reason: 'receipt already resolved' });
      continue;
    }
    const retryReason = !receipt?.retry && (task.nextAttemptAt != null || task.launchHistory != null) ? restoredRetryReason(task) : undefined;
    const business = receipt?.route?.business ?? task.businessConnectionId;
    const ctx = task.chatId === undefined ? null : { ...(receipt && { intake: receipt }), telegram: receipt?.telegram ?? telegram, chat: { id: task.chatId }, from: { id: task.requesterUserId ?? null }, message: { ...(business && { business_connection_id: business }), message_id: task.replyToMessageId ?? receipt?.route?.msg ?? null, message_thread_id: task.messageThreadId ?? null } };
    const options = { id, operation, createdAt: task.createdAt, url: task.url, args: task.args, ctx, requester: task.requester, infoBlock: task.infoBlock, command: task.command, commandAlias: task.commandAlias, tool: task.tool, perCommandIsolation: task.isolation, urlContext: task.urlContext, showLimits: task.showLimits === true, limitsAtStart: task.limitsAtStart, locale: task.locale };
    let item;
    if (targets.length > 0) {
      item = queue.enqueueAfter({ ...options, waitingReason: task.waitingReason }, { targets, mode: task.dependencyMode || 'success' });
    } else {
      item = queue.enqueue(options);
    }
    if (retryReason) {
      item.nextAttemptAt = task.nextAttemptAt;
      item.launchHistory = task.launchHistory;
      item.setWaiting(escapeMarkdown(retryReason));
    }
    item.requesterUserId = task.requesterUserId ?? item.requesterUserId;
    if (task.chatId !== undefined && (task.messageId !== undefined || task.replyToMessageId !== undefined)) item.messageInfo = { chatId: task.chatId, messageId: task.messageId, messageThreadId: task.messageThreadId ?? null };
    if (task.shutdownInterrupted === true) {
      item.sessionName = task.sessionName || null;
      const text = 'Recovering... Bot shutdown interrupted this request before launch. Requeued for the next capacity check.' + (item.sessionName ? '\nSession ' + item.sessionName : '');
      const receipt = await queue.updateItemMessage(item, escapeMarkdown(text));
      log('Recovered ' + id + ', original message edit: ' + receipt);
    }
    byId.set(id, item);
    restored.push(item);
    log(`♻️ Restored queued task ${id} (${task.url})`);
  }
  for (const { id, reason } of skipped) log(`Not restoring task ${id}: ${reason}`);
  return { restored, skipped };
}

/**
 * Create the instance state publisher.
 * @param {object} [options]
 * @param {object} [options.store] - Dual store (default: `createBotStateStore`).
 * @param {number} [options.intervalMs] - Snapshot interval.
 * @param {number} [options.heartbeatMs] - Write at least this often.
 */
export function createBotInstanceState({ store, env = process.env, verbose = false, intervalMs = Number(env.HIVE_MIND_STATE_PUBLISH_INTERVAL_MS) || DEFAULT_STATE_PUBLISH_INTERVAL_MS, heartbeatMs = DEFAULT_STATE_HEARTBEAT_MS, now = () => Date.now(), version = null, log = message => console.log(`[bot-state] ${message}`) } = {}) {
  const stateStore = store ?? createBotStateStore({ env, verbose, log });
  const trace = message => verbose && log(message);
  const instanceId = randomUUID();
  const owner = currentLockOwner(now);
  const instance = { id: instanceId, pid: owner.pid, hostname: owner.hostname, pidNamespace: owner.pidNamespace || undefined, startedAt: new Date(now()).toISOString(), version: version || undefined, publishIntervalMs: String(intervalMs), heartbeatMs: String(heartbeatMs) };
  let intake = { state: 'accepting' };
  let sources = null;
  let timer = null;
  let lastSignature = null;
  let priorSamples = {};
  let lastWriteAt = 0;
  let running = null;
  let rerun = false;
  let stopped = false;
  let restored = false;
  let ready = false;
  let mirrorNeedsRepair = false;
  let stopListening;
  const isIntakePaused = () => !ready || stopped || intake.state === 'draining';

  const collect = () => {
    const tasks = snapshotTasks({ queue: sources.queue, sessions: sources.getActiveSessions?.() || [] });
    const subscribers = snapshotSubscribers(sources.getSubscribers?.() || []);
    const stoppedChats = Object.fromEntries(sources.getStoppedChats?.() || []);
    const launching = Number(sources.getLaunchingCount?.() || 0);
    return { tasks, subscribers, stoppedChats, launching, signature: signatureOf(tasks, subscribers, stoppedChats, launching) };
  };

  async function publish({ force = false, final = false } = {}) {
    if (!restored) return null;
    const peeked = await stateStore.peek().catch(() => null);
    const intakeChanged = peeked && JSON.stringify(peeked.intake) !== JSON.stringify(intake);
    const due = now() - lastWriteAt >= heartbeatMs;
    if (!force && !final && !due && !intakeChanged && !mirrorNeedsRepair && collect().signature === lastSignature) return null;
    let snapshot;
    const result = await stateStore.update(draft => {
      const at = new Date(now()).toISOString();
      if (draft.intake.state === 'draining') {
        // Close the in-process gate before taking the acknowledged snapshot.
        // The files are visible to operators before the write promise settles.
        intake = draft.intake;
        if (draft.intake.acknowledgedBy !== instanceId) {
          draft.intake.acknowledgedAt = at;
          draft.intake.acknowledgedBy = instanceId;
          log(`🚧 Draining: new tasks are rejected and queued tasks wait for the next instance (requested by ${draft.intake.requestedBy || 'unknown'}${draft.intake.reason ? `: ${draft.intake.reason}` : ''})`);
        }
      }
      snapshot = collect();
      draft.instance = { ...instance, health: JSON.stringify({ ...probeHealth(now()), providers: sampleHealth(now()), providerHistory: sampleHistory(priorSamples), resources: resourceHealth() }), heartbeatAt: at, updatedAt: at, launching: snapshot.launching || undefined, stoppedAt: final ? at : undefined };
      draft.tasks = snapshot.tasks;
      draft.subscribers = snapshot.subscribers;
      draft.stoppedChats = snapshot.stoppedChats;
      return draft;
    });
    if (intake.state !== result.state.intake.state && result.state.intake.state === 'accepting') log('✅ Intake resumed: accepting new tasks');
    intake = result.state.intake;
    mirrorNeedsRepair = result.binaryStore === 'available' && !result.binaryWritten;
    lastSignature = snapshot.signature;
    lastWriteAt = now();
    trace(`Published ${Object.keys(snapshot.tasks).length} task(s), intake ${intake.state}${mirrorNeedsRepair ? ' (link-cli repair pending)' : result.consistent === false ? ' (repaired the link-cli copy)' : ''}`);
    return result;
  }

  /** Serialized publish; a request during a running publish runs once more afterwards. */
  async function tick(options) {
    if (stopped) return null;
    if (running) {
      rerun = true;
      return running;
    }
    running = publish(options)
      .then(result => {
        if (result && !stopped) ready = true;
        return result;
      })
      .catch(error => log(`⚠️ Could not publish the instance state: ${error.message}`))
      .finally(() => {
        running = null;
        if (rerun && !stopped) {
          rerun = false;
          tick();
        }
      });
    return running;
  }

  return {
    get instanceId() {
      return instanceId;
    },
    get store() {
      return stateStore;
    },
    get intake() {
      return intake;
    },
    isDraining: () => intake.state === 'draining',
    isIntakePaused,
    /**
     * Read the previous state, reset a drain that targeted an earlier
     * instance, restore subscribers and queued tasks, then publish on a timer.
     * @param {object} params
     * @param {object} params.queue - SolveQueue
     * @param {Function} params.getActiveSessions - session monitor snapshot
     * @param {Function} [params.getSubscribers] / [params.restoreSubscribers] / [params.onSubscribersChanged]
     * @param {Function} [params.getLaunchingCount] - direct launches not yet tracked
     * @param {Function} [params.restore] - `async tasks => ...` re-enqueues queued tasks
     */
    async start(params) {
      sources = params;
      if (params.queue) params.queue.isIntakePausedFn = isIntakePaused;
      let previous = null;
      const targetVersion = resolveBotStateMigrationTarget(env);
      const result = await stateStore.update(
        draft => {
          previous = cloneState(draft);
          if (draft.intake.state === 'draining' && draft.intake.instanceId !== instanceId) {
            log(`Intake was draining for instance ${draft.intake.instanceId || 'unknown'}; this new instance accepts tasks`);
            draft.intake = { state: 'accepting', resetAt: new Date(now()).toISOString(), previousRequest: draft.intake.requestedAt };
          }
          priorSamples = previousSamples(previous.instance?.health);
          draft.instance = { ...instance, heartbeatAt: instance.startedAt, updatedAt: instance.startedAt, health: JSON.stringify({ degraded: true, providerHistory: priorSamples }) };
          return draft;
        },
        { targetVersion }
      );
      intake = result.state.intake;
      log(`State: ${stateStore.paths.lino} (link-cli: ${result.binaryStore}, ${result.consistent === false ? 'repaired' : 'consistent'})`);
      const savedSubscribers = Object.values(previous?.subscribers || {});
      if (savedSubscribers.length && params.restoreSubscribers) log(`Restored ${params.restoreSubscribers(savedSubscribers)} subscriber(s)`);
      params.restoreStoppedChats?.(previous?.stoppedChats);
      if (params.restore) await params.restore(previous?.tasks || {});
      if (stopped) return previous;
      restored = true;
      const publishChange = () => tick({ force: true });
      const stopSubscribers = params.onSubscribersChanged?.(publishChange);
      const stopChats = params.onStoppedChatsChanged?.(publishChange);
      stopListening = () => {
        stopSubscribers?.();
        stopChats?.();
      };
      timer = setInterval(() => tick(), intervalMs);
      timer.unref?.();
      await tick({ force: true });
      return previous;
    },
    tick,
    checkpointCurrent: () => ready && !stopped && collect().signature === lastSignature,
    /** Final write with `stoppedAt`; queued tasks stay for the next instance. */
    async stop({ strict = false } = {}) {
      stopped = true;
      stopListening?.();
      if (timer) clearInterval(timer);
      timer = null;
      if (running) await running;
      if (strict) {
        const result = await publish({ final: true });
        if (!result?.state) throw new Error('Final queue checkpoint unavailable');
        return result;
      }
      return publish({ final: true }).catch(error => log(`⚠️ Could not write the final instance state: ${error.message}`));
    },
    /** Wrap the chat-stop checks so a draining instance rejects new tasks in every chat. */
    wrapChatStop({ isChatStopped, getChatStopInfo, getStoppedChatRejectMessage }) {
      const reason = () => (intake.state === 'draining' || stopped ? `This bot instance is draining before a restart${intake.reason ? ` (${intake.reason})` : ''}: running tasks finish, new tasks are not accepted. Please send the command again after the restart.` : 'The bot is loading its saved state. Please try again once it is ready.');
      return {
        isChatStopped: chatId => isIntakePaused() || isChatStopped(chatId),
        getChatStopInfo: chatId => getChatStopInfo(chatId) || (isIntakePaused() ? { reason: reason(), stoppedAt: intake.requestedAt } : null),
        getStoppedChatRejectMessage: (chatId, commandName = 'Command') => (isIntakePaused() && !isChatStopped(chatId) ? `❌ ${commandName} command rejected.\n\n🚧 ${reason()}` : getStoppedChatRejectMessage(chatId, commandName)),
      };
    },
  };
}

export default { DEFAULT_STATE_HEARTBEAT_MS, DEFAULT_STATE_PUBLISH_INTERVAL_MS, RESTORABLE_TASK_STATUSES, createBotInstanceState, queueItemToTask, restoreQueuedTasks, sessionToTask, snapshotSubscribers, snapshotTasks };
