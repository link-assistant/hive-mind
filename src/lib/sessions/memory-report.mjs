import { commentIdFor } from '../git-hosting/hosts.mjs';
import { formatWorker, workerEvidence } from './worker-progress.mjs';
import { diagnoseFailure } from '../runtime/errors/diagnosis.mjs';
import { postKillRecoveryNotice } from './kill/recovery.mjs';
import { hasCgroupOom, hasMainOom } from '../../recovery/oom.mjs';

// Separate public statements from operator diagnostics. No commands, log
// contents, session identifiers or provider errors belong in these comments.
export function warningBody(item) {
  const lines = ['## ⚠️ Solution Draft Log', ''];
  if (item.stopReason) lines.push(item.stopReason, 'The container also recorded an OOM event.');
  else if (item.interrupted) lines.push('⚠️ Container memory limit reached. The attempt was interrupted.');
  else if (item.exitCode === 0) lines.push('⚠️ Container memory limit reached. The session finished successfully.');
  else if (item.running) lines.push('⚠️ Container memory limit reached. The session is still running.');
  else lines.push('⚠️ Container memory limit reached. Impact on the session is unknown.');
  lines.push('', 'Attempt ' + item.number + ' · observed ' + item.observedAt);
  if (item.main) lines.push('The cgroup OOM killer terminated the main process.');
  else lines.push('A container OOM was observed. The affected process is unknown.');
  if (Number.isInteger(item.exitCode)) lines.push('Exit code ' + item.exitCode + '.');
  for (const [name, label] of [
    ['kills', 'Cgroup kills'],
    ['delta', 'New kills'],
    ['peak', 'Peak bytes'],
    ['limit', 'Limit bytes'],
  ]) {
    if (Number.isSafeInteger(item[name])) lines.push(label + ' ' + item[name]);
  }
  if (item.stopped) lines.push('No replacement session was launched.');
  if (item.links) lines.push('', item.links);
  else if (item.attachment) lines.push('', 'Sanitized log attachment ' + item.attachment + '.');
  return lines.join('\n');
}

export function restartBody(item) {
  const lines = ['## 🤖 AI Work Session Started', '', 'Automatically resumed at ' + item.startedAt + ' after [the OOM interruption](' + item.warningUrl + ')' + (item.maxAttempts ? ' (recovery ' + item.recovery + '/' + item.maxAttempts + ')' : '') + '.', '', 'Attempt ' + (item.number + 1) + ' · ' + (item.outcome || 'running') + '.'];
  const worker = workerEvidence(item.worker);
  if (worker) lines.push('', formatWorker(worker, Date.parse(item.workerUpdated), !item.outcome));
  if (item.runtimeLine) lines.push('', item.runtimeLine);
  return lines.join('\n');
}

export function observeMemory(session, status, { running = false, exitCode = null, observedAt = session.oomEventObservedAt, logEvent, attach = false, now = new Date().toISOString() } = {}) {
  const number = (session.memoryToolAttempts || 0) + (session.killRecoveryAttempts || 0) + (session.killRecoverySessionId ? 0 : 1);
  const previous = session.memoryReports?.at(-1);
  const current = previous?.number === number ? previous : null;
  const sample = status?.cgroupMemory;
  const kills = sample?.oomKills;
  const main = hasMainOom(status);
  if (!current && !observedAt && !hasCgroupOom(status)) return null;
  if (current?.startedAt) {
    if (!current.toolAttempt || !(kills > current.kills || main)) return null;
    // Another kill in the same container belongs to the resumed tool.
    session.memoryKillBaseline = current.kills;
    session.memoryToolAttempts = (session.memoryToolAttempts || 0) + 1;
    return observeMemory(session, status, { running, exitCode, observedAt: now, logEvent, attach, now });
  }
  if (!current && !main && !observedAt && Number.isSafeInteger(session.memoryKillBaseline) && kills <= session.memoryKillBaseline) return null;
  const newKills = Number.isSafeInteger(kills) ? Math.max(0, kills - (current?.kills ?? session.memoryKillBaseline ?? 0)) : undefined;
  const newObservation = !current || (main && !current.main) || (Number.isSafeInteger(kills) && kills > (current.kills ?? 0));
  const item = current || { number, observedAt: observedAt || now };
  if (!current) (session.memoryReports ??= []).push(item);
  if (Number.isSafeInteger(kills)) {
    item.kills = Math.max(kills, item.kills || 0);
    if (Number.isSafeInteger(session.memoryKillBaseline)) item.delta = Math.max(0, item.kills - session.memoryKillBaseline);
  }
  if (sample?.peakBytes) item.peak = Math.max(item.peak || 0, sample.peakBytes);
  if (sample?.limitBytes) item.limit = sample.limitBytes;
  if (attach && !item.attachment) item.attachment = 'pending';
  item.main ||= main;
  if (!running || item.exitCode == null) {
    item.running = running;
    item.exitCode = exitCode;
    item.interrupted = item.main;
  }
  if (item.suppressed === 'ready' && (main || (!running && exitCode !== 0))) delete item.suppressed;
  if (newObservation) logEvent?.('session_oom_observed', { sessionId: session.sessionId, executionUuid: session.executionUuid || status?.uuid, memoryAttempt: number, oomKills: item.kills, newKills, main: item.main, running: item.running, exitCode: item.exitCode });
  return item;
}

// Do not create a new warning for a survived event after this exact solve
// announced readiness. An already visible warning can still be finalized.
// Never discard the history for a real interruption and replacement launch.
export function reconcileReadyWarning(session, item) {
  const decision = session.solveDecision;
  if (!item || item.warningUrl || item.startedAt || item.interrupted || item.stopped || decision?.decision !== 'success' || decision.reason !== 'mergeable') return;
  if (item.target && item.target !== decision.prUrl) return;
  item.suppressed = 'ready';
  delete item.pending;
}

export function memoryCount(session) {
  return (session.memoryReports || []).reduce((sum, item) => sum + (item.delta ?? item.kills ?? 0), 0);
}

// A simultaneous pass must observe its predecessor's committed handles before
// deciding whether a create is necessary. Always re-evaluate the latest state.
const publishing = new WeakMap();
export async function publishMemoryReports(session, options) {
  while (publishing.has(session)) await publishing.get(session);
  const pass = publishInOrder(session, options);
  publishing.set(session, pass);
  try {
    return await pass;
  } finally {
    publishing.delete(session);
  }
}

async function publishInOrder(session, { pullRequestUrl, runCommand, verbose, persist = () => {}, publish = postKillRecoveryNotice } = {}) {
  const target = pullRequestUrl || session.resolvedPullRequestUrl || (session.urlContext?.type === 'pull' ? session.urlContext.normalized : null);
  if (!target) {
    for (const item of session.memoryReports || []) if (!item.suppressed && (!item.warningUrl || (item.startedAt && !item.startUrl))) item.pending = true;
    return false;
  }
  const handles = new Set();
  for (const item of session.memoryReports || []) {
    for (const url of [item.warningUrl, item.startUrl]) {
      if (!url) continue;
      if (handles.has(url) || !/^[1-9]\d*$/.test(commentIdFor(target, url))) {
        item.pending = true;
        await persist();
        return false;
      }
      handles.add(url);
    }
  }
  // Each confirmed handle is durable before the dependent post is attempted.
  for (const item of session.memoryReports || []) {
    if (item.suppressed) continue;
    if (item.target && item.target !== target) return false;
    for (const kind of ['warning', 'start']) {
      if (kind === 'start' && !item.startedAt) continue;
      if (kind === 'start' && verbose && !item.runtimeLine && session.tool && /^[a-z0-9-]{1,30}$/i.test(session.tool)) {
        const { formatSessionRuntimeLine } = await import('./runtime-provenance.mjs');
        item.runtimeLine = formatSessionRuntimeLine({ tool: session.tool });
      }
      const body = kind === 'warning' ? warningBody(item) : restartBody(item);
      const commentUrl = item[kind + 'Url'];
      if (commentUrl && item[kind + 'Body'] === body) {
        if (kind === 'warning' && item.pending && item.startedAt && !item.startUrl && (await persist()) === false) return false;
        continue;
      }
      const reconcile = Boolean(item[kind + 'Receipt']);
      const receipt = (item[kind + 'Receipt'] ??= globalThis.crypto.randomUUID());
      if (!commentUrl && !reconcile) {
        item.pending = true;
        item.target = target;
        if ((await persist()) === false) {
          delete item[kind + 'Receipt'];
          return false;
        }
      }
      const posted = await publish({ receipt, reconcile, pullRequestUrl: target, commentUrl, body, runCommand, verbose, fileSuffix: 'memory-' + globalThis.crypto.randomUUID() }).catch(error => ({ posted: false, error }));
      const url = posted?.url;
      if (posted?.posted !== true || posted.error || !/^[1-9]\d*$/.test(commentIdFor(target, url)) || (commentUrl ? url !== commentUrl : handles.has(url))) {
        item.pending = true;
        item.target = target;
        if (verbose) console.warn(diagnoseFailure('Memory ' + kind + ' publication', posted?.error, { attempt: item.number }).message);
        await persist();
        return false;
      }
      item.target = target;
      handles.add(url);
      item[kind + 'Url'] = url;
      item[kind + 'Body'] = body;
      item.pending = true;
      if ((await persist()) === false) return false;
    }
    if (item.pending) {
      delete item.pending;
      try {
        if ((await persist()) === false) {
          item.pending = true;
          return false;
        }
      } catch (error) {
        item.pending = true;
        throw error;
      }
    }
  }
  return true;
}

// Only a matching container sample can authorize a nested tool update.
// Never use comment IDs or URLs supplied by worker output.
export function reconcileToolMemory(session, event) {
  const memory = event?.memory;
  const item = session.memoryReports?.at(-1);
  if (!item || !Number.isSafeInteger(memory?.kills) || memory.kills <= 0 || memory.kills !== item.kills || !Number.isSafeInteger(memory.delta) || memory.delta <= 0 || memory.delta > (item.delta ?? item.kills) || (item.toolAttempt && event.attempt !== item.toolAttempt)) return false;
  if (memory.confirmedAt != null) {
    const confirmed = Date.parse(memory.confirmedAt);
    if (!(Date.parse(memory.observedAt) <= confirmed && confirmed <= Date.parse(event.at))) return false;
  }
  item.toolAttempt = event.attempt;
  item.interrupted = true;
  if (!item.startedAt && Number.isFinite(Date.parse(memory.confirmedAt))) item.startedAt = new Date(memory.confirmedAt).toISOString();
  if (item.startedAt && ['completed', 'failed'].includes(event.phase)) item.outcome = event.phase === 'completed' ? 'tool completed successfully' : 'tool attempt failed';
  if (!item.startedAt && ['cancelled', 'failed'].includes(event.phase)) item.stopped = true;
  return true;
}
