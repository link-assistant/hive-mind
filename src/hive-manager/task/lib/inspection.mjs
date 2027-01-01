import { finishEvidence } from '../../../lib/sessions/finish-evidence.mjs';
import { describeExitSignal } from '../../../lib/sessions/status.mjs';
import { infrastructureCause } from '../../../recovery/oom.mjs';
import { parentThread, inspectCodexParents } from './codex-agents.mjs';
import { reconnectCoverage } from '../../../recovery/event-index.mjs';
import { readDecision } from '../../../recovery/terminal.mjs';
import { correlatedEvents } from './correlated-events.mjs';
import { discoverTaskLinks } from '../../../lib/sessions/task-links.mjs';
import { taskLink } from '../../../lib/sessions/task-target.mjs';
import { HiveManagerError } from '../../lib/error.mjs';
import { stoppedAttempt, memoryFailure, classifyTaskFailure } from '../../../lib/cli/tasks/failure-signature.mjs';
import { readAttemptEvidence, summarizeTaskEvidence } from './evidence.mjs';
import { launchSignature, taskUuidPattern } from '../../../lib/cli/tasks/launch-failure.mjs';
import { mergeLaunchFailures, postStartFailure, preContainerFailure } from './launch-failures.mjs';

export { taskUuidPattern };

export function validateTaskUuid(uuid) {
  if (typeof uuid !== 'string' || !taskUuidPattern.test(uuid)) throw new HiveManagerError('INVALID_INPUT', 'Use the complete execution UUID.');
}

export function validateReportLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new HiveManagerError('INVALID_INPUT', 'Report limit must be between 1 and 1000.');
}

export function selectTask(tasks, uuid) {
  validateTaskUuid(uuid);
  const records = mergeLaunchFailures(tasks);
  const id = uuid.toLowerCase();
  const task = records.find(entry => entry.uuid === id) ?? records.find(entry => entry.launchSession === id || entry.attemptHistory?.some(a => a.launchSession === id));
  if (!task) throw new HiveManagerError('TASK_NOT_FOUND', 'No tracked execution matches that UUID.');
  return task;
}

function selectAttempt(tasks, { uuid, attempt }) {
  if (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt < 1)) throw new HiveManagerError('INVALID_INPUT', 'Use a positive attempt number.');
  const task = selectTask(tasks, uuid);
  const attempts = taskAttempts(task);
  const entry = attempts.get(attempt ?? selectedAttempt(task, uuid));
  return { task, attempts, entry };
}

export function selectedAttempt(task, uuid) {
  const id = uuid.toLowerCase();
  if (id !== task.uuid && id !== task.launchSession) return task.attemptHistory?.find(a => a.launchSession === id)?.number ?? latestAttempt(task);
  return latestAttempt(task);
}

export function timestamp(value) {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : 'Unknown';
}

export function failureKind(attempt) {
  const { status, exitCode } = attempt;
  if (stoppedAttempt(attempt)) return 'Operator stop';
  if (launchSignature(attempt) === 'launch-persistence-failed') return postStartFailure;
  if (launchSignature(attempt) === 'startup-gate') return 'Startup gate failure (before task command)';
  if (status === 'launch-failed') return preContainerFailure;
  if (memoryFailure(attempt)) return 'Memory exhaustion';
  if (exitCode === 127) return 'Command unavailable (exit 127)';
  const interruption = infrastructureCause(attempt);
  if (interruption) return 'Infrastructure interruption (' + interruption + ')';
  if (describeExitSignal(exitCode)) return 'Signal-range exit code';
  return 'Nonzero exit code';
}

export function taskBackend(task) {
  const backend = task.options?.isolated;
  return ['docker', 'screen', 'tmux', 'ssh'].includes(backend) ? backend : 'local';
}

export function latestAttempt(task) {
  return (
    task.attempt?.number ??
    Math.max(
      (Number(task.options?.resumeCount) || 0) + (Number(task.options?.recoveryAttempts) || 0) + 1,
      (task.attemptHistory || []).reduce((n, a) => Math.max(n, (a?.number || 0) + 1), 1)
    )
  );
}

export function taskAttempts(task) {
  const number = latestAttempt(task);
  const history = Array.isArray(task.attemptHistory) ? task.attemptHistory : [];
  if (!Number.isSafeInteger(number) || number < 1) throw new HiveManagerError('INVALID_INPUT', 'Invalid current attempt number.');
  const attempts = new Map();
  for (const attempt of history) {
    if (!Number.isSafeInteger(attempt?.number) || attempt.number < 1 || attempt.number >= number || attempts.has(attempt.number)) throw new HiveManagerError('INVALID_INPUT', 'Invalid or duplicate historical attempt number.');
    attempts.set(attempt.number, { status: 'executed', ...attempt });
  }
  attempts.set(number, { ...task, exitEvidence: task.exitEvidence ?? task.options?.exitEvidence, number, startedAt: task.attempt?.startedAt ?? task.startTime, logOffset: task.attempt?.logOffset });
  return attempts;
}

export function readSelectedAttempt(task, attempts, attempt, maxBytes) {
  const next = attempts.get(attempt.number + 1);
  const offset = (value, fallback) => (Number.isSafeInteger(value) && value >= 0 ? value : fallback);
  const start = offset(attempt.logOffset, attempt.number === 1 ? 0 : null);
  const end = offset(next?.logOffset, attempt.number === latestAttempt(task) ? Infinity : null);
  return readAttemptEvidence(task.logPath, start, end, maxBytes);
}

export async function attemptEvidence(task, attempts, attempt, maxBytes, collect = false) {
  const excerpt = await readSelectedAttempt(task, attempts, attempt, maxBytes);
  const context = taskLink(task.url || task.issueUrl || task.prUrl);
  const links = context && excerpt.available ? discoverTaskLinks(excerpt.text, context) : {};
  const decision = await readDecision({ ...attempt, prUrl: attempt.prUrl || task.prUrl, issueUrl: attempt.issueUrl || task.issueUrl, url: attempt.url || task.url });
  const result = { finish: finishEvidence(attempt), ...summarizeTaskEvidence(excerpt, { ...attempt, solveDecision: decision }), ...links };
  if (attempt.exitCode === 255 || result.finish.interruption) result.wrapper = decision ? 'decision recorded' : 'completion unverified';
  if (collect && excerpt.available) {
    const parents = [...(excerpt.prefixParents || []), ...excerpt.text.split('\n').map(parentThread).filter(Boolean)];
    if (result.codexAgentLimit || parents.length) {
      const policy = result.codexAgentLimit;
      const scope = result.codexAgentScope;
      result.codexAgents = { configured: policy?.limit ?? null, source: policy?.source ?? 'unknown', forwarded: scope?.forwarded ?? null, forwardedV2Total: scope?.forwardedV2Total ?? null, executionHome: scope?.executionHome ?? 'unknown', forwardingConflict: policy && (scope?.forwarded || scope?.forwardedV2Total) ? Boolean((scope.forwarded && scope.forwarded !== policy.limit) || (scope.forwardedV2Total && scope.forwardedV2Total - 1 !== policy.v2SpawnLimit)) : null, parents: await inspectCodexParents(parents, policy, { container: attempt.containerName ?? task.containerName ?? task.options?.containerName, live: attempt.status === 'executing' }) };
    }
  }
  Object.assign(result, await reconnectCoverage(task, attempt, excerpt, result.reconnects));
  if (decision) {
    result.solveDecision = decision;
    const linked = result.prUrl || attempt.prUrl || task.prUrl || (context?.type === 'pull' && task.url);
    // A PR merged during the run clears the solver's earlier no-change
    // verdict. Preserve the warning and require a matching merge receipt.
    const resolved = !result.noChanges || ['merged', 'auto-merged'].includes(decision.reason);
    if (attempt.exitCode === 0 && resolved && !decision.developmentLogIncomplete && !decision.publicationIncomplete && decision.decision === 'success' && ['merged', 'auto-merged', 'mergeable'].includes(decision.reason) && decision.checkedHeadSha && linked === decision.prUrl) {
      delete result.incompleteEvidence;
      result.confirmedSuccess = true;
      result.possibleFalseSuccess = false;
      result.decisionSource = 'receipt';
    } else if (result.solverSuccess && (decision.decision !== 'success' || (linked && linked !== decision.prUrl))) {
      result.decisionConflict = true;
    }
  }
  if (attempt.exitCode === 0 && !result.confirmedSuccess && (!result.available || decision)) result.incompleteEvidence = true;
  return result;
}

// Read only the end of failed signal attempts, within their own log offsets.
// A later /stop on a resumed UUID must not erase the first attempt.
export async function attributeStops(tasks, sessions = []) {
  const tracked = new Map(sessions.filter(s => s.sessionInfo.executionUuid).map(s => [s.sessionInfo.executionUuid, s.sessionInfo]));
  for (const task of tasks) {
    const session = tracked.get(task.uuid);
    if (session?.stopDeliveredAt) task.stopDeliveredAt = session.stopDeliveredAt;
    if (session?.previousExecutionUuids?.length) task.previousExecutionUuids ??= session.previousExecutionUuids;
    const attempts = taskAttempts(task);
    for (const attempt of attempts.values()) {
      if (!isFailedAttempt(attempt) || ![130, 137, 143].includes(attempt.exitCode) || attempt.exitEvidence?.mainOom) continue;
      const { text } = await readSelectedAttempt(task, attempts, attempt, 128 * 1024);
      if (text && classifyTaskFailure(attempt, text) === 'operator-stop') {
        const source = attempt.number === latestAttempt(task) ? task : task.attemptHistory.find(a => a.number === attempt.number);
        source.stopConfirmed = true;
      }
    }
  }
  return tasks;
}

export function isFailedAttempt(attempt) {
  if (stoppedAttempt(attempt) || attempt?.status === 'executing') return false;
  if (attempt && launchSignature(attempt)) return true;
  if (attempt?.status === 'failed') return true;
  return attempt?.status === 'executed' && Number.isSafeInteger(attempt.exitCode) && attempt.exitCode > 0;
}

function* failedAttempts(tasks) {
  for (const task of mergeLaunchFailures(tasks)) {
    const attempts = taskAttempts(task);
    for (const attempt of attempts.values()) {
      if (!isFailedAttempt(attempt)) continue;
      yield { task, attempts, attempt };
    }
  }
}

function addFailureGroup(groups, task, attempt, signature) {
  const backend = taskBackend(task);
  const kind = failureKind(attempt);
  const exitCode = attempt.exitCode;
  const key = `${backend}:${kind}:${exitCode}:${signature ?? ''}`;
  const group = groups.get(key) ?? { backend, kind, exitCode, count: 0, latest: null };
  if (signature !== undefined) group.signature = signature;
  group.count++;
  const finishedAt = timestamp(attempt.endTime ?? attempt.finishedAt);
  if (!group.latest || (finishedAt !== 'Unknown' && (group.latest.finishedAt === 'Unknown' || finishedAt > group.latest.finishedAt))) {
    group.latest = { id: task.uuid, attempt: attempt.number, finishedAt };
  }
  groups.set(key, group);
}

function sortedGroups(groups, limit) {
  return { groups: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, limit) };
}

function executionOutcome(task) {
  if (stoppedAttempt(task)) return 'stopped';
  if (infrastructureCause(task)) return 'interrupted';
  if (task.status === 'executing') return task.paused === true ? 'paused' : 'running';
  if (isFailedAttempt(task)) return 'failed';
  return task.status === 'executed' && task.exitCode === 0 ? 'succeeded' : 'unknown';
}

export function inspectTasks(tasks, { limit = 25 } = {}) {
  validateReportLimit(limit);
  const counts = { running: 0, paused: 0, succeeded: 0, failed: 0, unknown: 0 };
  const failures = [],
    previous = [];
  for (const task of mergeLaunchFailures(tasks)) {
    const attempts = taskAttempts(task);
    const latest = latestAttempt(task);
    const latestOutcome = executionOutcome(task);
    counts[latestOutcome] = (counts[latestOutcome] || 0) + 1;
    for (const attempt of attempts.values()) {
      if (!isFailedAttempt(attempt)) continue;
      const current = attempt.number === latest;
      if (current && !['failed', 'interrupted'].includes(latestOutcome)) continue;
      const finish = finishEvidence(attempt);
      const list = current ? failures : previous;
      list.push({
        id: task.uuid,
        ...(latest > 1 && { attempt: attempt.number, attemptRole: current ? 'latest' : 'earlier', latestOutcome }),
        exitCode: attempt.exitCode ?? null,
        finishedAt: finish.endedAt,
        ...((attempt.exitCode === 255 || infrastructureCause(attempt) || attempt.endTimeSource === 'observed-at') && { finish }),
        memoryExhausted: memoryFailure(attempt),
        reason: attempt.exitReason ?? null,
      });
    }
  }
  // Counts describe executions. The limit applies to executions with failures,
  // so even --limit 1 keeps the original cause alongside the failed retry.
  const ids = new Set([...new Set([...failures, ...previous].map(f => f.id))].slice(0, limit));
  return { counts, failures: [...failures, ...previous].filter(f => ids.has(f.id)) };
}

export function groupTaskFailures(tasks, { limit = 25 } = {}) {
  validateReportLimit(limit);
  const groups = new Map();
  for (const { task, attempt } of failedAttempts(tasks)) addFailureGroup(groups, task, attempt);
  return sortedGroups(groups, limit);
}

export async function groupTaskFailuresBySignature(tasks, { limit = 25 } = {}) {
  validateReportLimit(limit);
  const groups = new Map();
  // Read one bounded log tail at a time. The result never contains log lines.
  for (const { task, attempts, attempt } of failedAttempts(tasks)) {
    const launch = launchSignature(attempt);
    if (launch) {
      addFailureGroup(groups, task, attempt, launch);
      continue;
    }
    const { text } = await readSelectedAttempt(task, attempts, attempt, 512 * 1024);
    const decision = await readDecision({ ...attempt, prUrl: attempt.prUrl || task.prUrl, issueUrl: attempt.issueUrl || task.issueUrl, url: attempt.url || task.url });
    const signature = classifyTaskFailure({ ...attempt, solveDecision: decision }, text);
    if (signature !== 'operator-stop') addFailureGroup(groups, task, attempt, signature);
  }
  return sortedGroups(groups, limit);
}

export function inspectTaskWindow(tasks, selection) {
  const { entry } = selectAttempt(tasks, selection);
  const startedAt = timestamp(entry?.startedAt);
  const finishedAt = timestamp(entry?.endTime ?? entry?.finishedAt);
  if (startedAt === 'Unknown' || (finishedAt === 'Unknown' && entry?.status !== 'executing') || (finishedAt !== 'Unknown' && finishedAt < startedAt)) {
    throw new HiveManagerError('TASK_WINDOW_UNAVAILABLE', 'The selected attempt has no usable time window.');
  }
  return { startedAt, finishedAt: finishedAt === 'Unknown' ? null : finishedAt };
}

export async function collectTaskEvidence(tasks, selection) {
  const { task, attempts, entry } = selectAttempt(tasks, selection);
  if (!entry) throw new HiveManagerError('ATTEMPT_NOT_FOUND', 'No recorded attempt has the selected number.');
  const evidence = await attemptEvidence(task, attempts, entry, undefined, true);
  return { id: task.uuid, sessionId: task.sessionId, operation: task.operation, issueUrl: task.issueUrl || evidence.issueUrl, prUrl: task.prUrl || evidence.prUrl, attempt: entry.number, status: entry.status, exitCode: entry.exitCode ?? null, startedAt: timestamp(entry.startedAt), finishedAt: timestamp(evidence.finish.endedAt), controller: await correlatedEvents(task, entry), evidence };
}
