import { terminalLedger, replacedAttempt } from './terminal-ledger.mjs';
import { createInterface } from 'node:readline';
import { startupEvidence } from '../cli/tasks/launch-failure.mjs';
/**
 * Durable persistence for tracked Telegram work sessions.
 *
 * Issue #1927: the session monitor kept its registry purely in-memory
 * (`activeSessions` Map). When the bot process was killed/restarted that map was
 * lost, so a /solve running in a detached `$` session became an orphan the bot
 * could never report on — it just vanished. Requirement #2 asks the bot to
 * "detect restart … and if after bot start we have commands in `$`, try to
 * resume them, if they started before bot start time." Requirement #4 asks that
 * we never destroy previous data.
 *
 * This module persists the minimal, plain-data subset of each session's
 * metadata to disk so that after a restart the monitor can reload its registry
 * and keep watching detached sessions to completion. Two artifacts are written:
 *
 *   - `sessions.json`  — an atomically-rewritten snapshot of the *current* set
 *     of tracked sessions (the source of truth for resume).
 *   - `sessions-events.jsonl` — an append-only, timestamped audit log of every
 *     track/complete event. It is never truncated, so the full history of what
 *     ran (and when it ended) survives even total failures.
 *
 * The store is dependency-free and fully injectable for unit testing.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1927
 */

import { appendFailure, appendWarning } from '../logging/audit-append.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeCredentialText } from '../logging/sanitize/credential-sanitization-core.mjs';

// Only plain, serializable metadata is persisted. Runtime-only fields (the bot
// instance, cached limits snapshots, transient error strings) are deliberately
// excluded so the snapshot stays small and safe to reload.
// `args` (#1927 review follow-up) is persisted so a killed /solve can be resumed
// with its exact original invocation plus `--resume <lastSessionId>`.
// `commandAlias` (#2109) preserves the Telegram spelling (`solve`, `codex`,
// `claude`, etc.) so a bot notification never suggests a terminal-only command.
// `executionUuid` (#2154) is start-command's own identifier for the execution —
// the one `$ --list` prints. It differs from `sessionId`, so persisting it is
// what lets a restarted bot still correlate its sessions with the session list.
// Issue #2189 adds the fields that keep a completed session terminal and its
// per-poll cost constant:
//   - `completionNotifiedAt`/`completionExitCode`/`completionStatus` latch the
//     one delivered notification, so a restart between "notified" and
//     "untracked" finalizes silently instead of re-running the whole completion
//     pipeline and notifying the user again.
//   - `lastToolSessionId` caches the marker found by scanning the working
//     session log, so that scan is never O(log size) per poll.
//   - `killRecoveryAttempts`/`killRecoverySessionId`/`killRecoveryOfSession`
//     bound and record automatic recovery across restarts — without them a
//     reliably-crashing job could restart once per bot launch forever.
//   - `stopRequestedByUser`/`stopRequestedBy` must survive a restart too: with
//     `--on-session-kill=resume` now the default, forgetting that an operator
//     asked for the stop would relaunch the very work they cancelled.
// Issue #3209: `launchPending`/`launchedAt`/`containerSeenAt` record whether the
// session's execution was ever observed, so a restart during a slow launch does
// not mistake "not started yet" for "finished".
const PERSISTABLE_FIELDS = [
  'chatId',
  'messageId',
  'replyToMessageId',
  'businessConnectionId',
  'messageThreadId',
  'startTime',
  'url',
  'command',
  'operation',
  'commandAlias',
  'isolationBackend',
  'sessionId',
  'executionUuid',
  'queueItemId',
  'launchAttempt',
  'startup',
  'containerFilesystemStartBytes',
  'containerFilesystemLastBytes',
  'containerFilesystemLastObservedAt',
  'containerFilesystemInheritedBytes',
  'containerResourceLimits',
  'containerResourceLimitExceeded',
  'cpuPenalty',
  'tool',
  'infoBlock',
  'urlContext',
  'requesterUserId',
  'showLimits',
  'locale',
  'logPath',
  'args',
  'completionNotifiedAt',
  'completionDelivery',
  'terminalObservation',
  'privateCodex',
  'completionRevision',
  'completionRecordedFor',
  'completionExitCode',
  'completionStatus',
  'lastToolSessionId',
  'oomEventObservedAt',
  'memoryReports',
  'memoryToolAttempts',
  'memoryKillBaseline',
  'killRecoveryAttempts',
  'killRecoverySessionId',
  'killRecoveryOfSession',
  'rootSessionName',
  'rootStartTime',
  'previousExecutionUuids',
  'killRecoveryResumed',
  'killRecoveryInPlace',
  'killRecoveryResumeMode',
  'killRecoveryStartedAt',
  'killRecoveryLogStartBytes',
  'worker',
  'evidencePending',
  'retainedHead',
  'recoveryLifecycle',
  'capacityUnpausedAt',
  'recoveryNotices',
  'terminalNotice',
  'stopResumeCount',
  'stopPending',
  'stopDeliveredAt',
  'pausedTaskExited',
  'stopRequestedByUser',
  'stopRequestedBy',
  'paused',
  'pausedAt',
  'pausedBy',
  'pauseReason',
  'pauseCount',
  'pauseAlertedAt',
  'pauseCardState',
  'stopOutcome',
  'retainedForResume',
  'adoptedDocker',
  'observedContainerId',
  'dockerContainerName',
  'containerName',
  'sessionNameHistory',
  'recoveryContext',
  'explicitResumePending',
  'explicitResumeLogStartBytes',
  'pauseState',
  'pauseWorkingDirectory',
  'pauseRequestedBy',
  'onSessionKill',
  'resolvedIssueUrl',
  'resolvedPullRequestUrl',
  'fixProgress',
  'solveProgress',
  'solveDecision',
  'telegramRetryAt',
  'recoveryVolumes',
  'recoveryMemory',
  'recoveryWait',
  'githubDelivery',
  'lastExecutionAt',
  'livePullRequest',
  'launchPending',
  'hostHeartbeat',
  'hostInterruption',
  'launchGate',
  'launchedAt',
  'containerSeenAt',
];
// Issue #2303: the lowest host disk reading taken while the session ran, so a disk-full kill is still diagnosable after a restart.
PERSISTABLE_FIELDS.push('hostDiskMinAvailableBytes', 'hostDiskTotalBytes', 'hostDiskMinAvailableAt', 'hostDiskPath');
// Issue #2303: the streak of failed `$ --status` queries survives a restart, so a bot restart does not reset the limit.
PERSISTABLE_FIELDS.push('statusQueryErrorCount');
// Issue #2888: how often a kill-recovery chain was relaunched after solve
// refused to start for lack of disk space (exit 75).
PERSISTABLE_FIELDS.push('killRecoveryDiskDeferrals');
// Issue #2889: snapshot images to remove with the task's last container.
// Issue #3469: `/fix`'s created issue (`fixProgress`) and the live PR-link log
// scan (`livePullRequest`) survive a restart, so the PR link is still shown.
PERSISTABLE_FIELDS.push('killRecoverySnapshotImages', 'killRecoveryContainerName');

/**
 * Resolve the directory durable bot state is written to. Honors
 * HIVE_MIND_STATE_DIR, then a stable per-user fallback. Never throws.
 *
 * @param {object} [env=process.env]
 * @param {Function} [homedir=os.homedir]
 * @returns {string} Absolute directory path
 */
export function resolveBotStateDir(env = process.env, homedir = os.homedir) {
  const explicit = String(env.HIVE_MIND_STATE_DIR || '').trim();
  if (explicit) return explicit;
  const home = (() => {
    try {
      return homedir();
    } catch {
      return '/tmp';
    }
  })();
  return path.join(home, '.hive-mind', 'state');
}

function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Reduce a sessionInfo object to its persistable subset, normalizing the
 * startTime to an ISO string.
 * @param {object} sessionInfo
 * @returns {object}
 */
export function serializeSessionInfo(sessionInfo = {}) {
  const out = {};
  for (const field of PERSISTABLE_FIELDS) {
    if (sessionInfo[field] === undefined) continue;
    if (field === 'startTime') {
      const iso = toIso(sessionInfo.startTime);
      if (iso) out.startTime = iso;
      continue;
    }
    out[field] = sessionInfo[field];
  }
  return out;
}

/**
 * Rehydrate a persisted session record, converting startTime back to a Date.
 * @param {object} record
 * @returns {object}
 */
export function deserializeSessionInfo(record = {}) {
  const out = { ...record };
  if (out.startTime) {
    const date = new Date(out.startTime);
    if (!Number.isNaN(date.getTime())) out.startTime = date;
  }
  return out;
}

/**
 * Create a durable session store bound to a directory.
 *
 * @param {object} [options]
 * @param {string} [options.dir] - State directory (default: resolveBotStateDir()).
 * @param {object} [options.fsImpl=fs] - Injectable fs (for tests).
 * @param {Function} [options.now] - Injectable clock returning a Date.
 * @param {boolean} [options.verbose=false]
 * @param {object} [options.logger] - Optional bot logger for structured events.
 * @returns {object} Session store instance.
 */
export function createSessionStore(options = {}) {
  const { dir = resolveBotStateDir(), fsImpl = fs, now = () => new Date(), verbose = false, logger = null } = options;

  const terminal = terminalLedger(dir);
  let deliveryStore;
  const snapshotPath = path.join(dir, 'sessions.json');
  const eventsPath = path.join(dir, 'sessions-events.jsonl');
  let disabled = false;

  function log(level, message, meta) {
    if (logger && typeof logger[level] === 'function') logger[level](message, meta);
    else if (verbose) console.log(`[session-store] ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}`);
  }

  // Snapshot and audit-event I/O runs off the event loop (issues #3206, #3278):
  // the bot persists a session while it serves Telegram updates. Pending work
  // stays queued until it lands, so `flushSync()` at exit still has it.
  const fsp = fsImpl.promises || fs.promises;

  async function ensureDir() {
    if (disabled) return false;
    try {
      await fsp.mkdir(dir, { recursive: true });
      return true;
    } catch (error) {
      disabled = true;
      log('error', `Could not create state dir ${dir}: ${error.message} — persistence disabled`);
      return false;
    }
  }

  function parseSnapshot(raw) {
    const parsed = JSON.parse(raw);
    const sessions = parsed?.sessions;
    if ((parsed?.version !== undefined && parsed.version !== 1) || !sessions || typeof sessions !== 'object' || Array.isArray(sessions) || Object.values(sessions).some(session => !session || typeof session !== 'object' || Array.isArray(session))) throw new Error('Invalid session snapshot.');
    return sessions;
  }

  const backupPath = snapshotPath + '.corrupt';
  const backupOptions = { flag: 'wx', mode: 0o600 };
  async function readSnapshotMap(strict = false, updatingSnapshot = false) {
    let raw;
    try {
      raw = await fsp.readFile(snapshotPath);
      return parseSnapshot(raw);
    } catch (error) {
      if (raw === undefined && error.code === 'ENOENT') return {};
      if (updatingSnapshot && raw !== undefined && error instanceof SyntaxError) {
        // Preserve the exact bytes before recovering a truncated snapshot.
        // Never overwrite an earlier backup or downgrade an unknown layout.
        await fsp.writeFile(backupPath, raw, backupOptions);
        log('error', 'Saved malformed session snapshot to sessions.json.corrupt');
        return {};
      }
      if (strict || updatingSnapshot) throw new Error('Could not read the bot session snapshot.', { cause: error });
      log('error', 'Could not load session snapshot', { cause: error.code || error.name });
      return {};
    }
  }

  const snapshotPayload = sessions => JSON.stringify({ version: 1, updatedAt: toIso(now()), sessions }, null, 2);
  const tmpPath = `${snapshotPath}.tmp`;

  async function writeSnapshotMap(sessions) {
    if (!(await ensureDir())) return false;
    try {
      // Atomic replace: write tmp then rename so a crash mid-write never leaves
      // a half-written snapshot.
      await fsp.writeFile(tmpPath, snapshotPayload(sessions));
      await fsp.rename(tmpPath, snapshotPath);
      return true;
    } catch (error) {
      log('error', `Could not write session snapshot: ${error.message}`);
      return false;
    }
  }

  // Snapshot updates are read-modify-write steps applied in order. Each one
  // returns whether it changed the map, so an unchanged snapshot is not rewritten.
  const pendingUpdates = [];
  let updating = null;
  const pendingEvents = [];
  let writing = null;
  let exiting = false;

  const applyUpdates = (sessions, updates) => updates.reduce((changed, { update }) => update(sessions) || changed, false);

  async function writeSnapshots() {
    try {
      while (pendingUpdates.length > 0 && !exiting) {
        const count = pendingUpdates.length;
        let written = false;
        try {
          const sessions = await readSnapshotMap(true, true);
          if (exiting) return;
          const batch = pendingUpdates.slice(0, count);
          written = !applyUpdates(sessions, batch) || (await writeSnapshotMap(sessions));
        } catch (error) {
          log('error', 'Session update was not saved', { cause: error.cause?.code || error.code || error.name });
        }
        if (exiting) return;
        for (const { resolve } of pendingUpdates.splice(0, count)) resolve?.(written);
      }
    } finally {
      // Clear before a confirmed caller can enqueue its next write. A
      // Promise.finally handler would run one microtask too late.
      updating = null;
    }
  }

  function flushSnapshotSync() {
    exiting = true;
    const batch = pendingUpdates.splice(0, pendingUpdates.length);
    if (batch.length === 0) return;
    if (disabled) {
      for (const { resolve } of batch) resolve?.(false);
      return;
    }
    let sessions = {};
    let written = true;
    try {
      let raw;
      try {
        raw = fsImpl.readFileSync(snapshotPath);
        sessions = parseSnapshot(raw);
      } catch (error) {
        if (raw !== undefined && error instanceof SyntaxError) {
          fsImpl.writeFileSync(backupPath, raw, backupOptions);
          log('error', 'Saved malformed session snapshot to sessions.json.corrupt');
        } else if (raw !== undefined || error.code !== 'ENOENT') throw error;
      }
      if (applyUpdates(sessions, batch)) {
        fsImpl.mkdirSync(dir, { recursive: true });
        fsImpl.writeFileSync(tmpPath, snapshotPayload(sessions));
        fsImpl.renameSync(tmpPath, snapshotPath);
      }
    } catch (error) {
      written = false;
      log('error', `Could not write session snapshot: ${error.message}`);
    }
    for (const { resolve } of batch) resolve?.(written);
  }

  function updateSnapshot(update, confirm = false) {
    let resolve;
    const written = confirm
      ? new Promise(callback => {
          resolve = callback;
        })
      : undefined;
    pendingUpdates.push({ update, resolve });
    if (exiting) {
      flushSnapshotSync();
      return written;
    }
    if (!updating) updating = writeSnapshots();
    return written;
  }

  let lastAppendFailure;
  function recordAppendFailure(error, phase, count) {
    lastAppendFailure = appendFailure(error, phase, count);
    const message = '[session-store] ' + appendWarning(lastAppendFailure);
    if (typeof logger?.error === 'function') logger.error(message);
    else console.error(message);
  }

  async function writeEvents() {
    while (pendingEvents.length > 0 && !exiting) {
      if (!(await ensureDir())) {
        pendingEvents.length = 0;
        return;
      }
      const count = pendingEvents.length;
      try {
        await fsp.appendFile(eventsPath, pendingEvents.slice(0, count).join(''));
      } catch (error) {
        recordAppendFailure(error, 'append', count);
      }
      if (exiting) return;
      pendingEvents.splice(0, count);
    }
  }

  function flushEventsSync() {
    exiting = true;
    const count = pendingEvents.length;
    if (!count) return;
    try {
      fsImpl.appendFileSync(eventsPath, pendingEvents.splice(0, pendingEvents.length).join(''));
    } catch (error) {
      recordAppendFailure(error, 'exit', count);
    }
  }

  function appendEvent(type, sessionName, data) {
    if (disabled) return;
    const entry = { ts: toIso(now()), type, sessionName, ...data };
    pendingEvents.push(JSON.stringify(entry) + '\n');
    if (exiting) {
      deliveryStore?.flushSync();
      flushEventsSync();
      return;
    }
    if (!writing) {
      writing = writeEvents().finally(() => {
        writing = null;
      });
    }
  }

  /** Wait for queued writes. Check lastAppendFailure separately from snapshot confirmation. */
  async function flush() {
    while (writing || updating) await Promise.all([writing, updating]);
    if (deliveryStore) await deliveryStore.flush();
  }

  return {
    terminal,
    get deliveries() {
      return (deliveryStore ??= createSessionStore({ ...options, dir: path.join(dir, 'deliveries') }));
    },
    get snapshotPath() {
      return snapshotPath;
    },
    get lastAppendFailure() {
      return lastAppendFailure;
    },
    get eventsPath() {
      return eventsPath;
    },
    get disabled() {
      return disabled;
    },

    /**
     * Persist (upsert) a tracked session and append a `track` audit event.
     * @param {string} sessionName
     * @param {object} sessionInfo
     */
    persist(sessionName, sessionInfo, { replaceSessionName, confirm = false } = {}) {
      if (!sessionName) return;
      const serialized = serializeSessionInfo(sessionInfo);
      serialized.persistedAt = toIso(now());
      let applied = false;
      const written = updateSnapshot(sessions => {
        const current = sessions[sessionName];
        if (current && ((current.executionUuid === serialized.executionUuid && (current.launchAttempt > serialized.launchAttempt || (current.stopResumeCount || 0) > (serialized.stopResumeCount || 0))) || Date.parse(current.startTime) > Date.parse(serialized.startTime))) return false;
        if (replaceSessionName && replaceSessionName !== sessionName) delete sessions[replaceSessionName];
        sessions[sessionName] = serialized;
        applied = true;
        return true;
      }, confirm);
      appendEvent('track', sessionName, { sessionInfo: serialized });
      log('debug', `Requested persistence for session ${sessionName}`, { command: serialized.command, url: serialized.url });
      if (confirm) return written.then(saved => saved && applied);
    },

    /**
     * Remove a session from the snapshot and append a `complete` audit event.
     * The event records the terminal status/exit code so the history survives
     * even though the live snapshot no longer lists the session.
     * @param {string} sessionName
     * @param {object} [meta] - { status, exitCode }
     */
    remove(sessionName, meta = {}, { confirm = false } = {}) {
      if (!sessionName) return;
      let replaced = false;
      const written = updateSnapshot(sessions => {
        replaced = replacedAttempt(sessions[sessionName], meta);
        return !replaced && sessionName in sessions && delete sessions[sessionName];
      }, confirm);
      // Issue #2154: carry the reason (when the caller knows it) so the durable
      // event log says why a session ended, not just that it did.
      const record = () => {
        appendEvent('complete', sessionName, { status: meta.status ?? null, exitCode: meta.exitCode ?? null, reason: meta.reason ?? null, ...(meta.executionUuid && { executionUuid: meta.executionUuid }), ...(meta.queueItemId && { queueItemId: meta.queueItemId }), ...(Number.isSafeInteger(meta.launchAttempt) && { launchAttempt: meta.launchAttempt }), ...(meta.startup && { startup: startupEvidence(meta.startup) }) });
        log('debug', `Removed session ${sessionName} from snapshot`, meta);
      };
      if (confirm)
        return written.then(saved => {
          if (saved && !replaced) record();
          return saved && !replaced;
        });
      record();
    },

    /** Wait for queued writes. Check lastAppendFailure separately from snapshot confirmation. */
    flush,

    /**
     * Write queued snapshot updates and audit events synchronously, and every
     * later one too. Only for `process.on('exit')`, where the asynchronous
     * writers can no longer run.
     */
    flushSync() {
      flushSnapshotSync();
      deliveryStore?.flushSync();
      flushEventsSync();
    },

    /**
     * Load all persisted sessions as `{ sessionName, sessionInfo }` records with
     * startTime rehydrated to a Date.
     * Waits for the snapshot updates recorded so far, so it sees them.
     * @returns {Promise<Array<{sessionName: string, sessionInfo: object}>>}
     */
    async load({ strict = false } = {}) {
      while (updating) await updating;
      const sessions = await readSnapshotMap(strict);
      const out = [];
      for (const [sessionName, record] of Object.entries(sessions)) {
        if (await terminal.reconcile(sessionName, record)) out.push({ sessionName, sessionInfo: deserializeSessionInfo(record) });
      }
      return out;
    },
  };
}

/** Stopped workspaces to keep for explicit resume, plus durable freezes. */
export async function getProtectedTaskContainerNames(store = createSessionStore()) {
  const sessions = await store.load();
  return new Set(sessions.filter(({ sessionInfo }) => sessionInfo.isolationBackend === 'docker' && (sessionInfo.paused || sessionInfo.pauseState || sessionInfo.stopPending || sessionInfo.stopRequestedByUser || sessionInfo.retainedForResume || sessionInfo.explicitResumePending)).map(({ sessionName, sessionInfo }) => sessionInfo.dockerContainerName || sessionInfo.sessionId || sessionName));
}

// History is append-only. Do not allocate the whole journal and a second
// array of its lines on every manager list or queue restore.
async function* journalLines(fsImpl, file) {
  if (typeof fsImpl.createReadStream !== 'function') {
    yield* (await (fsImpl.promises || fs.promises).readFile(file, 'utf8')).split(/\r?\n/u);
    return;
  }
  const stream = fsImpl.createReadStream(file);
  try {
    yield* createInterface({ input: stream, crlfDelay: Infinity });
  } finally {
    stream.destroy();
  }
}

// Repeated snapshots of an attempt update its evidence. A legacy cleanup
// without an execution or attempt number must never select the last of
// several candidates. A failed launch may first learn its UUID at removal.
function trackedAttempt(attempts, entry, removed) {
  if (!attempts) return;
  const candidates = Array.from(attempts.values()).filter(info => (entry.queueItemId == null || entry.queueItemId === info.queueItemId) && (entry.launchAttempt == null || entry.launchAttempt === info.launchAttempt));
  const matches = entry.executionUuid ? candidates.filter(info => info.executionUuid === entry.executionUuid) : candidates;
  if (matches.length === 1) return matches[0];
  if (!removed && !matches.length && candidates.length === 1 && !candidates[0].executionUuid) return candidates[0];
}

/**
 * Read durable `launch-failed` completion records from `sessions-events.jsonl`,
 * joined with their preceding `track` metadata (url, tool, isolationBackend).
 * Used by `hive-manager tasks report` and Telegram `/queue` recovery so
 * pre-container launch failures remain visible across restarts.
 *
 * @param {{ dir?: string, fsImpl?: typeof fs, limit?: number, coverage?: object }} [options]
 * @returns {Promise<Array<{ sessionName: string, ts: string|null, status: string, exitCode: number|null, reason: string|null, tool: string|null, url: string|null, isolationBackend: string|null, startTime: string|null }>>}
 */
export async function readLaunchFailedEvents({ dir = resolveBotStateDir(), fsImpl = fs, limit = 100, coverage = {}, includeCompleted = false, finalAttemptsOnly = false, onTracked } = {}) {
  const eventsPath = path.join(dir, 'sessions-events.jsonl');
  const trackedBySession = new Map();
  const lastAttempt = new Map();
  const launchFailed = [];
  let malformed = 0;
  try {
    for await (const line of journalLines(fsImpl, eventsPath)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        malformed++;
        continue;
      }
      const eventType = typeof entry?.type === 'string' ? entry.type : typeof entry?.event === 'string' ? entry.event : null;
      const sessionName = typeof entry?.sessionName === 'string' ? entry.sessionName : typeof entry?.session === 'string' ? entry.session : null;
      if (!sessionName || !eventType || (eventType === 'track' && (!entry.sessionInfo || typeof entry.sessionInfo !== 'object' || Array.isArray(entry.sessionInfo)))) {
        malformed++;
        continue;
      }
      if (eventType === 'track') {
        onTracked?.(entry.sessionInfo, sessionName);
        // Only retain fields used by the history join. A reused session can
        // have a late cleanup from an earlier execution.
        const info = {};
        for (const key of ['executionUuid', 'queueItemId', 'launchAttempt', 'completionExitCode', 'completionNotifiedAt', 'completionStatus', 'startup', 'stopOutcome', 'resolvedIssueUrl', 'resolvedPullRequestUrl', 'tool', 'url', 'isolationBackend', 'startTime']) {
          if (entry.sessionInfo[key] !== undefined) info[key] = entry.sessionInfo[key];
        }
        const { queueItemId, launchAttempt, executionUuid } = info;
        const attempts = trackedBySession.get(sessionName) ?? new Map();
        // A queue launch receives its execution ID after its initial track.
        if (executionUuid && queueItemId && Number.isSafeInteger(launchAttempt)) attempts.delete(JSON.stringify([null, queueItemId, launchAttempt]));
        attempts.set(JSON.stringify([executionUuid, queueItemId, launchAttempt]), info);
        trackedBySession.set(sessionName, attempts);
        if (finalAttemptsOnly && queueItemId && Number.isSafeInteger(launchAttempt)) lastAttempt.set(queueItemId, Math.max(lastAttempt.get(queueItemId) || 0, launchAttempt));
      } else if (eventType === 'complete' && (includeCompleted || entry.status === 'launch-failed' || Number(entry.exitCode) > 0)) {
        const rawReason = typeof entry.reason === 'string' && entry.reason.trim() ? entry.reason.trim() : null;
        const removed = rawReason === 'retained-container-removed';
        const info = trackedAttempt(trackedBySession.get(sessionName), entry, removed);
        const queueItemId = entry.queueItemId ?? info?.queueItemId;
        const launchAttempt = entry.launchAttempt ?? info?.launchAttempt;
        const exitCode = removed ? info?.completionExitCode : entry.exitCode;
        const confirmed = Number.isInteger(exitCode) && exitCode >= 0;
        if (!includeCompleted && removed && exitCode === 0) continue;
        launchFailed.push({
          sessionName,
          ts: removed ? (info?.completionNotifiedAt ?? null) : (entry.ts ?? null),
          status: removed ? (confirmed ? (info.completionStatus ?? (exitCode ? 'failed' : 'finished')) : 'unknown') : entry.status,
          exitCode: removed && !confirmed ? null : (exitCode ?? null),
          ...((entry.executionUuid || info?.executionUuid) && { executionUuid: entry.executionUuid || info.executionUuid }),
          ...((entry.startup || info?.startup) && { startup: startupEvidence(entry.startup ?? info?.startup) }),
          ...(info?.stopOutcome && { stopOutcome: info.stopOutcome }),
          ...(info?.resolvedIssueUrl && { resolvedIssueUrl: info.resolvedIssueUrl }),
          ...(info?.resolvedPullRequestUrl && { resolvedPullRequestUrl: info.resolvedPullRequestUrl }),
          ...(queueItemId && { queueItemId }),
          ...(Number.isSafeInteger(launchAttempt) && { launchAttempt }),
          ...(removed && { cleanupAt: entry.ts, cleanup: rawReason }),
          reason: removed ? (confirmed ? 'Retained container removed after completion' : 'Attempt evidence unavailable') : rawReason ? sanitizeCredentialText(rawReason) : null,
          tool: typeof info?.tool === 'string' ? info.tool : null,
          url: typeof info?.url === 'string' ? info.url : null,
          isolationBackend: typeof info?.isolationBackend === 'string' ? info.isolationBackend : null,
          startTime: typeof info?.startTime === 'string' ? info.startTime : null,
        });
      }
    }
  } catch (error) {
    coverage.state = error?.code === 'ENOENT' ? 'missing' : 'unreadable';
    if (error?.code === 'ENOENT') return [];
    console.warn('[sessions] History unavailable', error.code || 'read failed');
    return [];
  }

  if (malformed) console.warn('[sessions] Incomplete history, malformed records:', malformed);
  // Queue history counts requests. The manager retains every individual attempt.
  const events = finalAttemptsOnly ? launchFailed.filter(event => !(lastAttempt.get(event.queueItemId) > event.launchAttempt)) : launchFailed;
  const omitted = Number.isInteger(limit) && limit >= 0 ? Math.max(0, events.length - limit) : 0;
  Object.assign(coverage, { state: malformed || omitted ? 'partial' : 'available', malformed, omitted });
  return omitted ? events.slice(omitted) : events;
}

// Stream the audit journal only when a live task is missing from sessions.json.
// Keep memory proportional to the missing IDs, never the number of events.
export async function readTaskReceipts(eventsPath, wanted) {
  const receipts = new Map();
  try {
    for await (const line of journalLines(fs, eventsPath)) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      const root = String(row.sessionName || '').replace(/(?:-resume-\d+)+$/, '');
      if (row.type === 'track' && wanted.has(root) && row.sessionInfo) receipts.set(root, deserializeSessionInfo(row.sessionInfo));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return receipts;
}
