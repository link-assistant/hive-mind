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

export const prerequisiteStop = reason => ['merge_prerequisite', 'merge_prerequisite_unverified'].includes(reason);
export function prerequisiteRecords(log) {
  return String(log)
    .split('\n')
    .flatMap(line => prerequisiteEvidence(stripSessionLogPrefix(line).replace(/^\[STDOUT\]\s*/, '')))
    .slice(-5);
}

export function describeStopOutcome(outcome) {
  if (!/^[a-z0-9_]{1,80}$/.test(outcome?.reason || '')) return '';
  if (['empty_fork_403', 'repository_empty'].includes(outcome.reason)) {
    const cause = outcome.reason === 'empty_fork_403' ? 'GitHub HTTP 403. Empty repositories cannot be forked.' : 'Repository has no commits.';
    return cause + ' Ask a maintainer with write access to make the first commit. Retry after verifying it on GitHub.';
  }
  const merge = mergeEvidence(outcome);
  if (prerequisiteStop(outcome.reason)) {
    const unknown = outcome.reason.endsWith('_unverified');
    const evidence = (Array.isArray(outcome.evidence) ? outcome.evidence : []).slice(-5).flatMap(row => prerequisiteEvidence('[HIVE-MIND PREREQUISITE] ' + row?.source + ' #' + row?.number + ' ' + row?.state));
    const target = /^[a-f0-9]{40,64}$/u.test(outcome.checkedHeadSha) && !outcome.inconclusive ? 'Implementation reached provider checks at ' + outcome.checkedHeadSha.slice(0, 12) + '.' : 'Implementation verification is inconclusive.';
    const reason = unknown ? 'Merge prerequisite unverified.' : 'Declared merge prerequisite unresolved.';
    const action = merge ? 'PR merged at ' + merge.mergedAt : unknown ? 'Check access to the PR and summaries, then retry.' : 'Resolve the dependency or correct the declaration, then retry.';
    return [target, reason, ...evidence.map(row => row.source + ' #' + row.number + ' ' + row.state), action].join(' ');
  }
  return 'Recorded stop (' + outcome.reason.replaceAll('_', ' ') + ')' + (merge ? ' · PR merged at ' + merge.mergedAt : '');
}

// Refresh only retained stops. Reconcile the original card, never re-run a
// task or post a second notification just because someone merged later.
export async function reconcileStop(info, { lookup, edit, record, persist, now = Date.now() }) {
  const stop = info.stopOutcome;
  const target = taskLink(info.resolvedPullRequestUrl || info.url);
  if (!stop || ['empty_fork_403', 'repository_empty'].includes(stop.reason) || target?.type !== 'pull' || stop.delivered || now < stop.nextCheck) return;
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

// Keep only typed reference data. Descriptions, URLs and comment excerpts
// are untrusted and may name a private project.
export function prerequisiteEvidence(line) {
  const marker = /^\[HIVE-MIND PREREQUISITE\] (pull request description|working session summary) #([1-9]\d{0,9}) (open|closed|unknown)$/.exec(line);
  if (marker) return [{ source: marker[1], number: Number(marker[2]), state: marker[3] }];
  const declaration = /^(?:- )?Declared in the (pull request description|working session summary): ".{0,2048}" — (.*)$/.exec(line);
  if (!declaration) return [];
  const references = [];
  for (const match of declaration[2].matchAll(/\[[\w.-]+\/[\w.-]+#([1-9]\d{0,9})\]\(https:\/\/[^)\s]+\/(?:issues|pull)\/\1\) is (open|closed|in an unknown state)\b/g)) {
    references.push({ source: declaration[1], number: Number(match[1]), state: match[2].startsWith('in ') ? 'unknown' : match[2] });
  }
  return references;
}
