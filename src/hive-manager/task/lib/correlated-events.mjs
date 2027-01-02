import { transportFields } from '../../../lib/telegram/state/root-events.mjs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { retainedBotLogs, resolveBotLogDir } from '../../../lib/telegram/state/logger.mjs';
import { readAttemptEvidence } from './evidence.mjs';

// Only these event names and allowlisted observations cross the publication boundary.
// Neither the message, the identifiers used to join it, nor arbitrary metadata do.
const categories = /\b(session_(?:terminal_observed|cleanup_finished|history_finalized|finalization_edit_failed|tracked|untracked|killed|completed|completion_notified|completion_unlatched|resumed|explicitly_resumed|launched|persistence_failed|delivery_failed|stop_requested|stop_failed|stop_delivered|oom_observed|kill_recovery_decision|kill_recovery_launched|kill_not_recovered|kill_report_skipped|recovery_lifecycle)|sessions_resumed|intake_received|queue_(?:added|pending|dispatched|started|completed|failed)|handler_(?:slow|stalled|failed)|background_(?:started|failed)|transport_warning|transport_reconciled|bot_(?:starting|launched|started|stopped|shutdown)|orchestrator_(?:started|stopped|queued|completed|failed)|heartbeat|ECONNRESET|getUpdates|sendMessage|editMessageText|OOM|SIGTERM|SIGKILL|ERROR|WARN)\b/i;
const lifecycle = /^(?:heartbeat|transport_warning|transport_reconciled|sessions_resumed|bot_|orchestrator_(?:started|stopped)|handler_|background_|getUpdates)/i;
const timePattern = /^\[?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z)\]?(?:\s|$)/;
const maxEvents = 32;
const maxFiles = 6;
function matches(value, line) {
  if (!value) return false;
  const key = String(value);
  if (key.length < 3) return false;
  let offset = -1;
  while ((offset = line.indexOf(key, offset + 1)) >= 0) {
    if (!/[\w-]/.test(line[offset - 1] || '') && !/[\w-]/.test(line[offset + key.length] || '')) return true;
  }
  return false;
}

const finalization = /^session_(terminal_observed|cleanup_finished|history_finalized|completion_notified|finalization_edit_failed)$/;
function timingFields(data, entry) {
  for (const key of ['endedAt', 'detectedAt', 'notifiedAt']) if (typeof data[key] === 'string' && Number.isFinite(Date.parse(data[key]))) entry[key] = new Date(data[key]).toISOString();
  for (const key of ['detectionDelayMs', 'queueMs', 'ticketMs', 'lockWaitMs', 'holdMs', 'elapsedMs', 'monitorQueueMs', 'probeMs', 'preparationMs', 'deliveryMs', 'cleanupQueueMs', 'cleanupMs']) if (Number.isSafeInteger(data[key]) && data[key] >= 0) entry[key] = data[key];
  if (['merged', 'unchanged', 'failed', 'absent'].includes(data.outcome)) entry.outcome = data.outcome;
  if (entry.endedAt && entry.notifiedAt && entry.endedAt <= entry.notifiedAt) entry.notificationDelayMs = Date.parse(entry.notifiedAt) - Date.parse(entry.endedAt);
  if (Array.isArray(data.databases))
    for (const phase of data.databases) {
      const key = /^(state|thread_history|turn_metadata)_\d{1,5}\.sqlite$/.exec(phase?.name)?.[1];
      if (!key || !Number.isSafeInteger(phase.durationMs) || phase.durationMs < 0 || !Number.isFinite(Date.parse(phase.finishedAt))) continue;
      entry[key + 'Ms'] = phase.durationMs;
      entry[key + 'FinishedAt'] = new Date(phase.finishedAt).toISOString();
    }
}
function describe(line, task, attempt) {
  const match = timePattern.exec(line);
  if (!match || !Number.isFinite(Date.parse(match[1]))) return null;
  const at = new Date(match[1]).toISOString();
  if (at.slice(0, 19) !== match[1].slice(0, 19)) return null;
  const message = line.slice(match[0].length).replace(/^(?:INFO|DEBUG|ERROR|WARN|VERBOSE)\s+/, '');
  const origin = /^\[(?:telegram-bot|orchestrator|root)@([0-9a-f]{8})\]\s+/.exec(message);
  const body = origin ? message.slice(origin[0].length) : message;
  // An exception, quoted transcript or URL in a payload cannot declare an event.
  const tag = /^EVENT\s+(\S+)/.exec(body)?.[1];
  const event = tag ? (categories.exec(tag)?.[1] === tag ? tag : null) : categories.exec(body)?.[1] || categories.exec(line)?.[1];
  const recovery = /^session_(?:recovery_lifecycle|kill_recovery_|kill_not_recovered)/.test(event);
  const record = body.match(/^EVENT [a-z_]+\s+(\{.*\})$/);
  let data;
  if (record)
    try {
      data = JSON.parse(record[1]);
    } catch {
      /* Retain only a possible mention. */
    }
  const labels = data?.containerLabels ?? data?.labels ?? data?.container?.Config?.Labels;
  const executions = [data?.executionUuid, labels?.['start-command.uuid']].filter(Boolean);
  const topic = data?.messageThreadId ?? data?.threadId ?? data?.message_thread_id;
  const chatMatch = task.chatId != null && String(data?.chatId) === String(task.chatId) && (task.threadId == null || String(topic) === String(task.threadId));
  const sessionMatch = [task.sessionName, task.sessionId, task.options?.sessionName, attempt.sessionName].some(id => id && [data?.sessionName, data?.sessionId, labels?.['start-command.session']].includes(id));
  const queueMatch = task.queueId && data?.queueId === task.queueId;
  const owned = Boolean(data && (executions.length ? executions.every(id => task.uuid === id) : sessionMatch || queueMatch) && (recovery || data.attempt == null || data.attempt === attempt.number));
  const related = chatMatch || [task.uuid, task.sessionId, task.sessionName, task.options?.sessionName, attempt.sessionName, task.issueUrl, task.prUrl, task.url, task.containerName, attempt.containerName, task.options?.containerName, task.queueId].some(value => matches(value, line)) || (matches(task.chatId, line) && (!task.threadId || matches(task.threadId, line)));
  const scope = owned ? 'owned' : related ? 'mention' : lifecycle.test(event) ? 'context' : null;
  const observation = { at, scope, event: event || 'activity' };
  if (owned && executions.length && finalization.test(event)) timingFields(data, observation);
  if (origin) observation.boot = origin[1];
  // Recovery numbering is separate from start-command's execution attempts.
  if (event === 'session_recovery_lifecycle') {
    if (['waiting', 'launching', 'running', 'completed', 'failed', 'stopped', 'cancelled', 'unknown', 'superseded'].includes(data?.phase)) observation.phase = data.phase;
    if (owned && Array.isArray(data.githubActions)) observation.githubActions = data.githubActions.filter(action => ['created', 'edited', 'retry', 'unchanged'].includes(action)).slice(0, 2);
    if (['container', 'tool'].includes(data?.kind)) observation.kind = data.kind;
  }
  if (recovery && Number.isSafeInteger(data?.attempt)) observation.recovery = data.attempt;
  if (event === 'session_terminal_observed' && ['launch-unobserved', 'terminal-disappearance'].includes(data?.backendPhase)) observation.backendPhase = data.backendPhase;
  if (event === 'session_oom_observed') {
    if (Number.isSafeInteger(data?.newKills) && data.newKills >= 0) observation.newKills = data.newKills;
    if (Number.isSafeInteger(data?.memoryAttempt)) observation.memoryAttempt = data.memoryAttempt;
    for (const key of ['main', 'running']) if (typeof data?.[key] === 'boolean') observation[key] = data[key];
  }
  if (event === 'heartbeat') {
    if (Number.isSafeInteger(data?.handlers?.running)) observation.handlers = data.handlers.running;
    if (Number.isSafeInteger(data?.handlers?.background?.running)) observation.background = data.handlers.background.running;
  }
  if (event === 'transport_reconciled' && data?.operation === 'editMessageText' && Number.isSafeInteger(data.delayMs) && data.delayMs >= 0 && data.delayMs <= 3600000) Object.assign(observation, { operation: data.operation, delayMs: data.delayMs });
  if (event === 'transport_reconciled' && ['getChatAdministrators', 'getChatMemberCount'].includes(data?.operation) && Number.isSafeInteger(data.recoveredAttempts) && data.recoveredAttempts > 0) Object.assign(observation, { operation: data.operation, recoveredAttempts: data.recoveredAttempts });
  if (event === 'transport_warning') Object.assign(observation, transportFields(data));
  for (const key of ['exitCode', 'activeSessions', 'attempt', 'running', 'failed', 'queued', 'processingCount', 'oomKills', 'botStartTime']) {
    if (key === 'attempt' && recovery) continue;
    if (Number.isSafeInteger(data?.[key])) observation[key] = data[key];
  }
  return observation;
}

async function excerpt(source, names, dir, task, attempt, start, end, missing) {
  const result = { source, state: missing || 'missing', events: [], malformed: 0, truncated: names.length > maxFiles, unreadable: 0 };
  const unique = new Map();
  let readable = 0;
  for (const name of names.slice(0, maxFiles)) {
    const part = await readAttemptEvidence(join(dir, name), 0, Infinity, 512 * 1024);
    if (!part.available) {
      result.unreadable++;
      continue;
    }
    readable++;
    result.truncated ||= part.bounded;
    for (const line of part.text.split('\n')) {
      if (!line) continue;
      const entry = describe(line, task, attempt);
      if (!entry) {
        result.malformed++;
        continue;
      }
      // A long merge may outlive the context window. Require an exact
      // execution and exit time before extending it beyond this attempt.
      if (!entry.scope || entry.at < start) continue;
      if (entry.at > end && !(entry.scope === 'owned' && finalization.test(entry.event) && entry.endedAt && Date.parse(entry.endedAt) === Date.parse(end) - 300000)) continue;
      if (unique.size >= maxEvents) {
        result.truncated = true;
        const displaced = [...unique].find(([, old]) => old.scope === 'context' || (entry.scope === 'owned' && old.scope === 'mention'));
        if (!displaced && entry.scope === 'owned' && finalization.test(entry.event)) {
          const older = [...unique].find(([, old]) => !finalization.test(old.event));
          if (older) unique.delete(older[0]);
          else continue;
        } else if (!displaced || entry.scope === 'context') continue;
        else unique.delete(displaced[0]);
      }
      unique.set(JSON.stringify(entry), entry);
    }
  }
  result.events = [...unique.values()].sort((a, b) => a.at.localeCompare(b.at));
  if (readable) result.state = result.events.length ? 'available' : 'no related entries';
  else if (names.length) result.state = 'empty or unreadable';
  return result;
}

export async function correlatedEvents(task, attempt, { dir = resolveBotLogDir(), now = Date.now() } = {}) {
  const begin = Date.parse(attempt.startedAt);
  const finish = attempt.status === 'executing' ? now : Date.parse(attempt.endTime ?? attempt.finishedAt);
  const valid = Number.isFinite(begin) && Number.isFinite(finish) && finish >= begin;
  const start = valid ? new Date(begin - 300000).toISOString() : null;
  const end = valid ? new Date(finish + 300000).toISOString() : null;
  let missing = valid ? null : 'unknown task window';
  const names = valid
    ? await readdir(dir).catch(error => {
        missing = error.code === 'ENOENT' ? 'directory missing' : 'directory unreadable';
        return [];
      })
    : [];
  const sources = [];
  for (const [source, files] of [
    ['telegram', retainedBotLogs(names)],
    ...['orchestrator', 'root'].map(name => [
      name,
      names
        .filter(file => new RegExp('^(?:hive-)?' + name + '(?:-[0-9TZ-]+)?\\.log(?:\\.\\d+)?$').test(file))
        .sort()
        .reverse(),
    ]),
  ]) {
    sources.push(await excerpt(source, files, dir, task, attempt, start, end, missing));
  }
  return { start, end, sources };
}

export function eventLines(window) {
  if (!window) return [];
  const lines = ['', '### Controller events', ''];
  for (const source of window.sources) {
    lines.push('- ' + source.source + ' · ' + source.state + (source.truncated ? ' · truncated' : '') + (source.malformed ? ' · invalid timestamps ' + source.malformed : '') + (source.unreadable ? ' · unavailable segments ' + source.unreadable : ''));
    for (const { at, scope, event, ...counts } of source.events) lines.push('  - ' + [at, source.source, scope, event, ...Object.entries(counts).map(([k, v]) => k + '=' + v)].join(' '));
  }
  return lines;
}
