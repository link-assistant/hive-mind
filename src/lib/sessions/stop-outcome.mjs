import { stripSessionLogPrefix } from '../runtime/child-exit.mjs';
import { taskLink } from './task-target.mjs';

// Keep the historical stop code even if it was a misclassification. The
// current PR state must never turn a failed attempt into a successful exit.
export function stopCode(log) {
  let code;
  for (const raw of String(log || '').split('\n')) {
    const line = stripSessionLogPrefix(raw).replace(/^\[STDOUT\]\s*/, '');
    const match = /^🛑 Automation stopped \[([a-z0-9_]{1,80})\]:/.exec(line);
    if (match) code = match[1];
  }
  return code;
}

export function mergeEvidence(state) {
  const time = Date.parse(state?.mergedAt);
  if (!Number.isFinite(time)) return null;
  return { mergedAt: new Date(time).toISOString(), ...(/^[a-f0-9]{40,64}$/.test(state.headSha) && { mergeHead: state.headSha }) };
}

export function describeStopOutcome(outcome) {
  if (!/^[a-z0-9_]{1,80}$/.test(outcome?.reason || '')) return '';
  const merge = mergeEvidence(outcome);
  return 'Recorded stop (' + outcome.reason.replaceAll('_', ' ') + ')' + (merge ? ' · PR merged at ' + merge.mergedAt : '');
}

// Refresh only retained stops. Reconcile the original card, never re-run a
// task or post a second notification just because someone merged later.
export async function reconcileStop(info, { lookup, edit, record, persist, now = Date.now() }) {
  const stop = info.stopOutcome;
  const target = taskLink(info.resolvedPullRequestUrl || info.url);
  if (!stop || target?.type !== 'pull' || stop.delivered || now < stop.nextCheck) return;
  stop.nextCheck = now + 5 * 60 * 1000;
  if (!stop.mergedAt) {
    const merge = mergeEvidence(await lookup(target.normalized));
    if (!merge) return;
    Object.assign(stop, merge);
    persist();
  }
  record(stop);
  if (info.messageId) {
    const issue = taskLink(info.resolvedIssueUrl || info.url);
    const text = [describeStopOutcome(stop), 'Attempt exit code ' + (info.completionExitCode ?? 'unknown'), issue?.type === 'issue' && issue.normalized, target.normalized].filter(Boolean).join('\n');
    await edit(text);
  }
  stop.delivered = true;
  persist();
}
