import { workerEvidence } from '../../../lib/sessions/worker-progress.mjs';
import { commentIdFor } from '../../../lib/git-hosting/hosts.mjs';
import { taskOperation } from '../../../lib/sessions/task-operation.mjs';
import { taskLink } from '../../../lib/sessions/task-target.mjs';
import { mergeEvidence } from '../../../lib/sessions/stop-outcome.mjs';
import { taskUuidPattern } from '../../../lib/cli/tasks/launch-failure.mjs';

// The monitor snapshot is deliberately removed at completion. Join the last
// journal entry by execution UUID, never by repository or reusable name.
export function sessionEvidence(info) {
  const record = {};
  if (info.stopRequestedByUser || info.stopPending) record.stopRequestedByUser = true;
  const terminal = info.terminalObservation;
  if (Number.isFinite(Date.parse(terminal?.detectedAt))) {
    record.terminalObservation = { detectedAt: new Date(terminal.detectedAt).toISOString(), exitCode: Number.isInteger(terminal.exitCode) ? terminal.exitCode : null, endedAt: Number.isFinite(Date.parse(terminal.endedAt)) ? new Date(terminal.endedAt).toISOString() : null };
  }
  const worker = workerEvidence(info.worker);
  if (worker) record.worker = worker;
  if (['ready', 'verify', 'blocked', 'confirmed'].includes(info.completionDelivery)) record.completionDelivery = info.completionDelivery;
  if (info.command || info.operation) record.operation = taskOperation(info);
  const issue = taskLink(info.resolvedIssueUrl || info.issueUrl || info.urlContext?.resolvedIssueUrl || info.fixProgress?.issueUrl || info.url);
  const pull = taskLink(info.resolvedPullRequestUrl || info.prUrl || info.livePullRequest?.url || info.url);
  if (issue?.type === 'issue') record.issueUrl = issue.normalized;
  if (pull?.type === 'pull') record.prUrl = pull.normalized;
  if (typeof info.sessionId === 'string' && taskUuidPattern.test(info.sessionId)) record.sessionId = info.sessionId;
  if (typeof info.stopOutcome?.reason === 'string' && /^[a-z0-9_]{1,80}$/.test(info.stopOutcome?.reason || '')) {
    const { reason, delivered, nextCheck, pending } = info.stopOutcome;
    record.stopOutcome = { reason, ...mergeEvidence(info.stopOutcome) };
    if (Number.isSafeInteger(nextCheck) && nextCheck >= 0) record.stopOutcome.nextCheck = nextCheck;
    if (record.stopOutcome.mergedAt) {
      if (delivered === true) record.stopOutcome.delivered = true;
      else if (['edit', 'missing task card'].includes(pending)) record.stopOutcome.pending = pending;
    }
  }
  if (Array.isArray(info.memoryReports)) {
    record.memoryReports = info.memoryReports
      .filter(item => Number.isSafeInteger(item?.number) && item.number > 0)
      .map(item => {
        const result = {};
        for (const key of ['number', 'kills', 'delta', 'limit', 'peak', 'exitCode']) if (Number.isSafeInteger(item[key]) && (key === 'exitCode' || item[key] >= 0)) result[key] = item[key];
        for (const key of ['main', 'interrupted', 'running', 'pending']) if (typeof item[key] === 'boolean') result[key] = item[key];
        for (const key of ['startedAt', 'observedAt']) if (typeof item[key] === 'string' && Number.isFinite(Date.parse(item[key]))) result[key] = new Date(item[key]).toISOString();
        if (typeof item.outcome === 'string' && /^(?:completed successfully|outcome unknown|ended with exit code \d{1,3}|tool completed successfully|tool attempt failed)$/.test(item.outcome)) result.outcome = item.outcome;
        if (['pending', 'published', 'unavailable'].includes(item.attachment)) result.attachment = item.attachment;
        for (const key of ['warningUrl', 'startUrl']) if (record.prUrl && commentIdFor(record.prUrl, item[key])) result[key] = item[key];
        return result;
      });
  }
  return record;
}

export function recordSession(map, info, delivery = false) {
  if (typeof info.executionUuid !== 'string' || !taskUuidPattern.test(info.executionUuid)) return;
  const record = sessionEvidence(info);
  const current = map.get(info.executionUuid);
  if (delivery && current?.sessionId && record.sessionId && current.sessionId !== record.sessionId) return;
  if (Object.keys(record).length) map.set(info.executionUuid, delivery ? { ...current, ...record } : record);
}

export function linkedTaskList(output, records) {
  // Text and links notation are rendered upstream. Label contradictory
  // launcher output within its own record, independently of the journal.
  if (output.startsWith('Executions\n') || output.startsWith('executions\n')) {
    output = output
      .split(/(?=^Execution Status$|^ {4}[a-f0-9-]+$)/gim)
      .map(block => (/^\s*exit ?code:?\s+0\s*$/im.test(block) ? block.replace(/^([ \t]*)exit ?reason(:?\s+"?memory-exhaustion\b.*)$/gim, '$1launcherMemoryHint$2') : block))
      .join('');
  }
  if (!records.size) return output;
  if (output.startsWith('Executions\n'))
    return output.replace(/^(UUID:\s*([a-f0-9-]+))$/gim, (line, _, uuid) => {
      const row = records.get(uuid);
      return [line, row?.completionDelivery && 'Telegram delivery: ' + row.completionDelivery, row?.operation && 'Operation:         ' + row.operation, row?.issueUrl && 'Issue:             ' + row.issueUrl, row?.prUrl && 'Pull request:      ' + row.prUrl].filter(Boolean).join('\n');
    });
  if (output.startsWith('executions\n'))
    return output.replace(/^ {4}([a-f0-9-]+)$/gim, (line, uuid) => {
      const row = records.get(uuid);
      return [line, row?.completionDelivery && '      completionDelivery "' + row.completionDelivery + '"', row?.operation && '      operation "' + row.operation + '"', row?.issueUrl && '      issueUrl "' + row.issueUrl + '"', row?.prUrl && '      prUrl "' + row.prUrl + '"'].filter(Boolean).join('\n');
    });
  return output;
}
