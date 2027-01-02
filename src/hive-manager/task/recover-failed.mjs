import { memoryFailure } from '../../lib/cli/tasks/failure-signature.mjs';
import { resumeGeneration } from '../../recovery/manager-resume.mjs';
import { inspect } from '../../pressure/docker.mjs';
import { barrier, readState, withCapacity } from '../../pressure/state.mjs';
import { resumeIsolatedSession } from '../../lib/docker/isolation/resume.mjs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createSessionStore } from '../../lib/sessions/store.mjs';
import { withStateLock } from '../../lib/runtime/state-lock.mjs';
import { aliasResumeCommand, solveTask, issueTarget } from './lib/recovery-command.mjs';
import { docker, snapshotSpace } from './lib/snapshot-space.mjs';
import { latestAttempt, taskAttempts } from './lib/inspection.mjs';
import { readExecutionStore } from './lib/read-execution-store.mjs';
import { observedWatchers } from './lib/watchers.mjs';
import { listTrackedTasks } from './report.mjs';

const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const usage = `Usage: hive-manager tasks recover-failed [--limit NUMBER] [--apply [--wait SECONDS]]
       hive-manager tasks recover-failed --execution UUID --attempt NUMBER [--max-resumes NUMBER] [--apply [--wait SECONDS]]
Preview stopped, detached Docker tasks with confirmed out-of-memory evidence.
Select the exact execution and failed attempt to review a known Telegram alias exit 127 or a later memory failure.
The default permits one resume. Set --max-resumes (1–10) to review a later attempt.
Only --apply resumes eligible tasks after rechecking the record and snapshot headroom.
With --wait, track the new attempts to completion and report their exit codes.
`;

function taskFacts(task) {
  const { options } = task;
  const family = options?.rootSession || options?.sessionNameHistory?.[0] || options?.sessionName;
  const resumes = Number(options?.resumeCount ?? 0);
  return {
    task,
    ...solveTask(task.command),
    family,
    container: options?.sessionName || (resumes === 0 ? family : null),
    resumes,
    attempt: latestAttempt(task),
    startedAt: Date.parse(task.attempt?.startedAt || options?.resumedAt || task.startTime),
  };
}

function eligible({ task, container, attempt, resumes, alias, knownAlias }, policy) {
  if (!uuidPattern.test(task.uuid ?? '') || task.status !== 'executed' || !Number.isInteger(task.exitCode) || task.exitCode <= 0) return false;
  if (!/^[a-zA-Z\d][a-zA-Z\d_.-]*$/.test(container ?? '') || task.options?.isolated !== 'docker' || task.options.isolationMode !== 'detached' || task.options.stopRequestedAt) return false;
  if (!Number.isSafeInteger(resumes) || resumes < 0 || !Number.isSafeInteger(attempt) || attempt <= resumes || attempt > policy.maxResumes) return false;
  if (policy.execution && (task.uuid !== policy.execution || attempt !== policy.attempt)) return false;
  if (alias) return Boolean(policy.execution && knownAlias && task.exitCode === 127);
  return memoryFailure(task);
}

function belongsTo(name, family) {
  return Boolean(family && (name === family || name?.startsWith(`${family}-resume-`)));
}

function recoveryPlan(executions, containers, sessions, policy) {
  const tasks = executions.map(taskFacts);
  const pendingSessions = sessions.filter(({ sessionInfo }) => sessionInfo.launchPending || sessionInfo.explicitResumePending || sessionInfo.stopPending || sessionInfo.stopRequestedByUser || sessionInfo.stopDeliveredAt || (sessionInfo.paused && sessionInfo.status !== 'executed') || sessionInfo.pausedBy);
  const busyTargets = new Set(pendingSessions.map(({ sessionInfo }) => issueTarget(sessionInfo.url)).filter(Boolean));
  const busyFamilies = new Set();
  for (const { task, target, family, container } of tasks) {
    const active = containers.some(active => active.uuid === task.uuid || active.name === container || (family && (active.family === family || belongsTo(active.name, family))));
    const tracked = pendingSessions.some(({ sessionName, sessionInfo }) => sessionInfo.executionUuid === task.uuid || belongsTo(sessionName, family) || (family && sessionInfo.rootSessionName === family));
    if (active || tracked || task.status === 'executing' || task.paused === true || task.options?.launchPending === true) {
      if (target) busyTargets.add(target);
      if (family) busyFamilies.add(family);
    }
  }

  const checkedTargets = new Set();
  const checkedFamilies = new Set();
  const candidates = [];
  const recent = tasks.filter(({ startedAt }) => Number.isFinite(startedAt)).sort((a, b) => b.startedAt - a.startedAt);
  for (const entry of recent) {
    const { target, family } = entry;
    const checked = checkedTargets.has(target) || checkedFamilies.has(family);
    if (target) checkedTargets.add(target);
    if (family) checkedFamilies.add(family);
    if (checked || !target || !family || busyTargets.has(target) || busyFamilies.has(family) || !eligible(entry, policy)) continue;
    candidates.push(entry);
    if (candidates.length >= policy.limit) break;
  }
  return candidates;
}

async function currentPlan(policy) {
  const executions = policy.profile ? await readExecutionStore({ allowMissing: true }) : await listTrackedTasks();
  let active;
  try {
    active = await docker(['ps', '--format', '{{.Names}}\t{{.Label "start-command.root-session"}}\t{{.Label "start-command.uuid"}}']);
  } catch {
    throw new Error('Could not inspect running Docker tasks. Check access to the task daemon.');
  }
  const containers = active
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [name, family, uuid] = line.split('\t');
      return { name, family, uuid };
    });
  return recoveryPlan(executions, containers, await createSessionStore().load({ strict: policy.profile }), policy);
}

const capacity = (execution, snapshot) => ({ recovery: true, execution, extra: 2 * snapshot.writableLayerBytes });

async function reviewCandidate(entry, requireIdentity, watchers) {
  const { task, container, family, alias, attempt, target } = entry;
  const { uuid: id, exitCode, endTime } = task;
  const snapshot = await snapshotSpace({ id, family, container, containerId: task.options.containerId, exitCode, requireIdentity });
  const command = alias ? await aliasResumeCommand(task, alias, target) : undefined;
  const candidate = { id, attempt, nextAttempt: attempt + 1, exitCode, finishedAt: endTime ?? null, recovery: alias ? 'telegram-alias' : 'memory-exhaustion', snapshot };
  if (alias && !command) candidate.blocked = 'unrecognized-alias-arguments';
  if (watchers?.has(container) || watchers?.has(snapshot.containerId?.slice(7))) candidate.blocked = 'completion-watcher-present';
  if (snapshot.state === 'ready' && !candidate.blocked) {
    const blocker = await barrier(capacity(id, snapshot));
    if (blocker) candidate.blocked = blocker;
    else if (!snapshot.generation && (await readState('current'))) candidate.blocked = 'container-generation-unverified';
  }
  if (requireIdentity && snapshot.state === 'ready' && !candidate.blocked) {
    candidate.approval = `sha256:${createHash('sha256')
      .update(JSON.stringify([id, attempt, entry.startedAt, endTime, exitCode, family, snapshot.containerId, snapshot.generation, task.command, command]))
      .digest('hex')}`;
  }
  return { candidate, command };
}

async function resumeCandidate({ task: { uuid: id }, attempt, container: containerName }, command, profile, snapshot) {
  const launch = () => resumeIsolatedSession(id, { command, requireRetained: true, executionUuid: id, containerName });
  const result = await withCapacity(capacity(id, snapshot), async () => {
    if (!snapshot.generation) {
      const { dockerForkRoot } = await import('../../lib/docker/isolation/failed-launch-cleanup.mjs');
      if ((await readState('current')) || (await dockerForkRoot({ sessionId: containerName }))) throw new Error('Cannot verify Docker generation');
      return launch();
    }
    const task = { ...snapshot.generation, name: containerName, execution: id };
    return resumeGeneration({ ...task, manager: true }, launch, { probe: async () => ({ ...task, ...(await inspect(task)) }) });
  });
  if (!result.success) throw new Error('Retained task resume unconfirmed.');
  // A well-formed receipt for a previous start can have the same UUID and
  // Docker name. Check the exact successor in the durable launcher history.
  const tasks = profile ? await readExecutionStore() : await listTrackedTasks(15000);
  const matches = tasks.filter(task => task.uuid === id);
  const task = matches[0];
  if (matches.length !== 1 || task.options?.isolated !== 'docker') throw new Error('Ambiguous recovery record.');
  const expected = attempt + 1;
  const history = task.attemptHistory ?? [];
  const archived = history.filter(item => item.number === expected);
  const current = latestAttempt(task) === expected;
  if ((current && (archived.length || task.options?.launchPending)) || (!current && (latestAttempt(task) < expected || archived.length !== 1))) throw new Error('Recovery attempt unconfirmed.');
  const record = current ? task : archived[0];
  const name = current ? task.options.sessionName : record.sessionName;
  if ((name && name !== result.sessionName) || !['executing', 'executed', 'failed'].includes(record.status)) throw new Error('Inconsistent recovery attempt.');
}

const recoveryLock = action => withStateLock('hive-manager-task-recovery', action, { timeoutMs: 5000, staleMs: 60 * 60 * 1000 });

export async function previewProfileRecovery(policy) {
  const entries = await currentPlan(policy);
  const candidates = [];
  if (!entries.length) return candidates;
  const watchers = await observedWatchers();
  for (const entry of entries) candidates.push((await reviewCandidate(entry, true, watchers)).candidate);
  return candidates;
}

export async function applyProfileRecovery(policy, { id, attempt, approval }) {
  return recoveryLock(async () => {
    const selection = { ...policy, execution: id, attempt, limit: 1 };
    const [entry] = await currentPlan(selection);
    if (!entry) return { id, attempt, state: 'changed' };
    const { candidate, command } = await reviewCandidate(entry, true);
    if (!candidate.approval || candidate.approval !== approval) return { id, attempt, state: 'changed', snapshot: candidate.snapshot };
    // Snapshot sizing can take time. Recheck the family and watcher just before resuming.
    const [current] = await currentPlan(selection);
    if (!current || !sameFailure(entry, current)) return { id, attempt, state: 'changed' };
    const watchers = await observedWatchers();
    if (watchers.has(current.container) || watchers.has(candidate.snapshot.containerId.slice(7))) return { id, attempt, state: 'changed' };
    try {
      await resumeCandidate(current, command, true, candidate.snapshot);
      return { id, attempt, nextAttempt: candidate.nextAttempt, state: 'resumed' };
    } catch {
      return { id, attempt, state: 'resume-unconfirmed' };
    }
  });
}

function sameFailure(a, b) {
  return a.attempt === b.attempt && a.startedAt === b.startedAt && a.container === b.container && a.task.options.containerId === b.task.options.containerId && a.task.exitCode === b.task.exitCode && a.task.endTime === b.task.endTime && a.task.command === b.task.command;
}

async function followRecoveries(outcomes, attempts, seconds) {
  const pending = new Set(outcomes.filter(outcome => outcome.state === 'resumed'));
  const deadline = performance.now() + seconds * 1000;
  while (pending.size && performance.now() < deadline) {
    try {
      const tasks = await listTrackedTasks(Math.max(1, Math.ceil(deadline - performance.now())));
      const byId = new Map(tasks.map(task => [task.uuid, task]));
      for (const outcome of pending) {
        const task = byId.get(outcome.id);
        const attempt = task && taskAttempts(task).get(attempts.get(outcome.id));
        if (!['executed', 'failed'].includes(attempt?.status)) continue;
        outcome.completion = { attempt: attempt.number, exitCode: Number.isInteger(attempt.exitCode) ? attempt.exitCode : null, finishedAt: attempt.endTime ?? attempt.finishedAt ?? null };
        pending.delete(outcome);
      }
    } catch (error) {
      if (performance.now() < deadline) throw error;
    }
    if (pending.size) await delay(Math.min(2000, Math.max(0, deadline - performance.now())));
  }
  for (const outcome of pending) outcome.completion = null;
}

function integerInRange(value, upper) {
  const number = Number(value);
  return /^\d+$/.test(value ?? '') && number >= 1 && number <= upper;
}

async function recoverFailed() {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' }, limit: { type: 'string' }, execution: { type: 'string' }, attempt: { type: 'string' }, 'max-resumes': { type: 'string' }, apply: { type: 'boolean' }, wait: { type: 'string' } } });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  const execution = values.execution?.toLowerCase();
  const maxResumes = values['max-resumes'] ?? '1';
  if (!integerInRange(values.limit ?? '3', 10)) throw new Error('Recovery limit must be between 1 and 10.');
  if (!integerInRange(maxResumes, 10) || (values['max-resumes'] !== undefined && execution === undefined)) throw new Error('--max-resumes requires --execution and a limit between 1 and 10.');
  if ((execution !== undefined || values.attempt !== undefined) && (!uuidPattern.test(execution ?? '') || !integerInRange(values.attempt, 10) || values.limit !== undefined)) throw new Error('Select a complete --execution UUID and its --attempt (1–10) separately from --limit.');
  if (values.wait !== undefined && (!values.apply || !integerInRange(values.wait, 3600))) throw new Error('--wait requires --apply and between 1 and 3600 seconds.');
  const policy = { execution, attempt: Number(values.attempt), maxResumes: Number(maxResumes), limit: execution ? 1 : Number(values.limit ?? '3') };
  const attempts = new Map();
  const action = async () => {
    const entries = await currentPlan(policy);
    const candidates = [];
    const outcomes = [];
    for (const entry of entries) {
      const { candidate } = await reviewCandidate(entry);
      candidates.push(candidate);
      if (!values.apply) continue;
      const { id, nextAttempt } = candidate;
      const current = (await currentPlan({ ...policy, limit: 10 })).find(({ task }) => task.uuid === id);
      if (!current || !sameFailure(entry, current)) {
        outcomes.push({ id, state: 'changed' });
        continue;
      }
      const review = await reviewCandidate(current);
      const blocked = review.candidate.blocked ?? (review.candidate.snapshot.state === 'ready' ? null : review.candidate.snapshot.state);
      if (blocked) {
        outcomes.push({ id, state: 'blocked', reason: blocked, snapshot: review.candidate.snapshot });
        continue;
      }
      try {
        await resumeCandidate(current, review.command, false, review.candidate.snapshot);
        attempts.set(id, nextAttempt);
        outcomes.push({ id, state: 'resumed' });
      } catch {
        outcomes.push({ id, state: 'resume-failed' });
        break;
      }
    }
    return { mode: values.apply ? 'apply' : 'preview', candidates, outcomes };
  };
  const result = values.apply ? await recoveryLock(action) : await action();
  if (values.wait) await followRecoveries(result.outcomes, attempts, Number(values.wait));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.outcomes.some(({ state }) => state === 'resume-failed')) throw new Error('A resume could not be confirmed. Check tasks status before retrying.');
  if (values.apply && execution && !result.candidates.length) throw new Error('The selected attempt is no longer eligible. Check tasks status and the recovery limit.');
  if (result.outcomes.some(({ state, completion }) => state !== 'resumed' || (values.wait && completion?.exitCode !== 0))) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await recoverFailed();
  } catch (error) {
    process.stderr.write(`hive-manager: ${error.message}\n`);
    process.exitCode = 1;
  }
}
