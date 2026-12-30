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
  const route = () => JSON.stringify([info.executionUuid, info.launchAttempt, info.resolvedPullRequestUrl || info.url, info.chatId, info.messageThreadId, info.businessConnectionId, info.messageId]);
  const original = route();
  const current = () => info.stopOutcome === stop && route() === original;
  stop.nextCheck = now + 5 * 60 * 1000;
  if (!stop.mergedAt) {
    const merge = mergeEvidence(await lookup(target.normalized));
    if (!merge || !current()) return;
    Object.assign(stop, merge);
  }
  // Missing status IDs and failed edits remain in the delivery store. Never
  // authorize a new send or repeat the merge lookup once it is confirmed.
  stop.pending = info.messageId ? 'edit' : 'missing task card';
  if ((await persist()) === false || !current()) return;
  record(stop);
  if (!info.messageId || !current()) return;
  const issue = taskLink(info.resolvedIssueUrl || info.url);
  const text = [describeStopOutcome(stop), 'Attempt exit code ' + (info.completionExitCode ?? 'unknown'), issue?.type === 'issue' && issue.normalized, target.normalized].filter(Boolean).join('\n');
  await edit(text);
  if (!current()) return;
  delete stop.pending;
  stop.delivered = true;
  await persist();
}
