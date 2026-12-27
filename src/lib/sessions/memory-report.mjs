import { postKillRecoveryNotice } from './kill/recovery.mjs';
import { hasCgroupOom, hasMainOom } from '../../recovery/oom.mjs';

// Separate public statements from operator diagnostics. No commands, log
// contents, session identifiers or provider errors belong in these comments.
export function warningBody(item) {
  const lines = ['## ⚠️ Solution Draft Log', ''];
  if (item.interrupted) lines.push('⚠️ Container memory limit reached. The attempt was interrupted.');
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
  if (item.attachment) lines.push('', 'Sanitized log attachment ' + item.attachment + '.');
  return lines.join('\n');
}

export function restartBody(item) {
  const lines = ['## 🤖 AI Work Session Started', '', 'Automatically resumed at ' + item.startedAt + ' after [the OOM interruption](' + item.warningUrl + ').', '', 'Attempt ' + (item.number + 1) + ' · ' + (item.outcome || 'running') + '.'];
  return lines.join('\n');
}

export function observeMemory(session, status, { running = false, exitCode = null, observedAt = session.oomEventObservedAt, attach = false, now = new Date().toISOString() } = {}) {
  const number = (session.killRecoveryAttempts || 0) + (session.killRecoverySessionId ? 0 : 1);
  const previous = session.memoryReports?.at(-1);
  const current = previous?.number === number ? previous : null;
  const sample = status?.cgroupMemory;
  const kills = sample?.oomKills;
  const main = hasMainOom(status);
  if (!current && !observedAt && !hasCgroupOom(status)) return null;
  if (current?.startedAt) return current;
  if (!current && !main && !observedAt && Number.isSafeInteger(session.memoryKillBaseline) && kills <= session.memoryKillBaseline) return null;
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
  return item;
}

export async function publishMemoryReports(session, { pullRequestUrl, runCommand, verbose, persist = () => {}, publish = postKillRecoveryNotice } = {}) {
  const target = pullRequestUrl || session.resolvedPullRequestUrl || (session.urlContext?.type === 'pull' ? session.urlContext.normalized : null);
  if (!target) return false;
  // Each confirmed handle is durable before the dependent post is attempted.
  for (const item of session.memoryReports || []) {
    if (item.target && item.target !== target) return false;
    for (const kind of ['warning', 'start']) {
      if (kind === 'start' && !item.startedAt) continue;
      const body = kind === 'warning' ? warningBody(item) : restartBody(item);
      if (item[kind + 'Body'] === body) continue;
      const commentUrl = item[kind + 'Url'];
      const posted = await publish({ pullRequestUrl: target, commentUrl, body, runCommand, verbose, fileSuffix: 'memory-' + globalThis.crypto.randomUUID() });
      const url = posted.url || commentUrl;
      if (!posted.posted || !url?.startsWith(target + '#')) {
        item.pending = true;
        persist();
        return false;
      }
      item.target = target;
      item[kind + 'Url'] = url;
      item[kind + 'Body'] = body;
      delete item.pending;
      persist();
    }
  }
  return true;
}
