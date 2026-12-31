/** One subscription registry on the same bind mount as stock Codex auth.
 * Only the elected verifier contacts the provider. A fresh generation or a
 * reset deadline invalidates its lease, including across process restarts. */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withSharedAuthRefreshLock } from '../lib/auth/shared-auth-refresh-lock.mjs';
import { interruptibleSleep } from '../lib/runtime/interruptible-sleep.mjs';
import { codexStatePaths, isRoutedCodex, reconcileOperatorAuth } from './shared.mjs';

const file = 'limit-waiters.json';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const pollMs = 2000;
const recheckMs = 60000;
export function recoveryDirectory(env = process.env, home = homedir()) {
  if (isRoutedCodex(env)) return join(home, '.codex', '.hive-mind-router-limits');
  return env.CODEX_AUTH_HOME || codexStatePaths(home).auth;
}

async function generation(directory) {
  try {
    const stat = await fs.lstat(join(directory, 'auth.json'), { bigint: true });
    return stat.isFile() ? [stat.ino, stat.mtimeNs, stat.ctimeNs].join('-') : 'absent';
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent';
    throw error;
  }
}

// The shared volume is also writable by task processes. Never expose a
// stored provider response or arbitrary diagnostic text through manager or IPC.
function publicSample(sample) {
  if (!sample) return;
  const category = ['usable', 'quota', 'auth', 'storage', 'temporary', 'rate_limited', 'unknown'].includes(sample.category) ? sample.category : 'unknown';
  const windows = [0, 1].map(index => {
    const value = sample.windows?.[index];
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  });
  return { verified: sample.verified === true && category === 'usable', category, windows };
}

async function readState(directory) {
  let input;
  try {
    input = await fs.open(join(directory, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await input.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.size > 4 * 1024 * 1024) throw new Error('Invalid Codex wait state');
    const state = JSON.parse(await input.readFile('utf8'));
    if (!Number.isSafeInteger(state?.generation) || state.generation < 0 || !state.tasks || typeof state.tasks !== 'object' || Array.isArray(state.tasks)) throw new Error('Invalid Codex wait state');
    for (const key of ['checkedAt', 'sharedCheckedAt', 'nextCheck', 'leaseUntil', 'lastSuccessfulProbe']) if (state[key] != null && !Number.isFinite(state[key])) throw new Error('Invalid Codex wait time');
    for (const task of Object.values(state.tasks)) {
      if (!Number.isFinite(task?.deadline) || (task.ready != null && !Number.isFinite(task.ready)) || (task.claimed != null && !Number.isFinite(task.claimed))) throw new Error('Invalid Codex wait task');
    }
    state.sample = publicSample(state.sample);
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { generation: 0, tasks: {} };
    // eslint-disable-next-line preserve-caught-error -- JSON parse errors may quote untrusted file contents
    throw new Error('Cannot read shared Codex wait state');
  } finally {
    await input?.close();
  }
}

async function update(directory, operation) {
  return withSharedAuthRefreshLock({ directory, lockName: 'limit-waiters.lock', waitMs: 3000 }, async ({ assertCurrent }) => {
    const state = await readState(directory);
    const result = await operation(state);
    const stage = join(directory, '.auth-' + randomUUID().replaceAll('-', ''));
    try {
      await fs.writeFile(stage, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
      await assertCurrent();
      await fs.rename(stage, join(directory, file));
    } finally {
      await fs.rm(stage, { force: true });
    }
    return result;
  });
}

export function quotaUsable(response) {
  if (response?.success !== true) return false;
  const primary = response.raw?.rate_limit;
  if (response.raw?.additional_rate_limits != null && !Array.isArray(response.raw.additional_rate_limits)) return false;
  const extra = response.additionalRateLimits ?? [];
  if (!Array.isArray(extra)) return false;
  let verified = primary?.allowed === true;
  const permits = (allowed, reached) => (allowed == null || allowed === true) && (reached == null || reached === false);
  if (!permits(primary?.allowed, primary?.limit_reached)) return false;
  for (const limit of [...(response.usage == null ? [] : [response.usage]), ...extra]) {
    if (!limit || typeof limit !== 'object' || Array.isArray(limit) || !permits(limit.allowed, limit.limitReached)) return false;
    for (const window of [limit.currentSession, limit.allModels]) {
      const value = window?.percentage;
      if (value == null) continue;
      if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/u.test(value.trim()))) return false;
      if (!Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) >= 100) return false;
      verified = true;
    }
  }
  return verified;
}

export async function freshUsage(directory = recoveryDirectory()) {
  if (isRoutedCodex(process.env)) return (await import('../lib/limits/router.mjs')).getSelectedRouterLimits('codex', { fresh: true, signal: AbortSignal.timeout(5000) });
  const { getCodexUsageLimits } = await import('../lib/limits/index.mjs');
  return getCodexUsageLimits(false, join(directory, 'auth.json'), 'https://chatgpt.com/backend-api', AbortSignal.timeout(5000));
}

export async function signalAuthReady(directory = recoveryDirectory()) {
  await update(directory, state => {
    state.changed = true;
  });
}

function needsCheck(state, marker, now) {
  return state.changed || state.marker !== marker || ((state.leaseUntil || 0) <= now && (state.lease || now >= state.nextCheck || Object.values(state.tasks).some(task => !task.claimed && task.deadline > (state.sharedCheckedAt ?? state.checkedAt) && task.deadline <= now)));
}

export async function registerWait(directory, id, deadline, now = Date.now(), resetAt = deadline) {
  if (!/^[a-f0-9-]{36}\.\d+$/i.test(id) || !Number.isFinite(deadline)) throw new Error('Invalid Codex wait registration');
  await update(directory, async state => {
    for (const [key, task] of Object.entries(state.tasks)) if ((task.claimed || task.deadline) + 7 * 86400000 < now) delete state.tasks[key];
    state.marker ??= await generation(directory);
    state.nextCheck ??= now + recheckMs;
    state.checkedAt ??= now - 1;
    if (!state.tasks[id] && deadline <= now) state.changed = true;
    state.tasks[id] ??= { deadline, since: now, resetAt };
  });
}

export async function checkWait(directory, id, { verify = freshUsage, now = Date.now, log = () => {} } = {}) {
  const snapshot = await readState(directory);
  const task = snapshot.tasks[id];
  if (!task || task.claimed) return 'duplicate';
  const marker = await generation(directory);
  if (!task.recheck && task.ready == null && !needsCheck(snapshot, marker, now())) return 'waiting';
  const lease = randomUUID();
  const decision = await update(directory, state => {
    const current = state.tasks[id];
    if (!current || current.claimed) return 'duplicate';
    const targeted = current.recheck && !needsCheck(state, marker, now());
    if (targeted && state.leaseUntil > now()) return 'waiting';
    if (targeted || needsCheck(state, marker, now())) {
      if (!targeted) delete current.recheck;
      state.target = targeted ? id : null;
      state.lease = lease;
      state.leaseUntil = now() + 10000;
      state.marker = marker;
      state.changed = false;
      if (!targeted) for (const entry of Object.values(state.tasks)) delete entry.ready;
      return 'verify';
    }
    if (current.ready != null && now() >= current.ready) {
      current.claimed = now();
      return 'resume';
    }
    return 'waiting';
  });
  if (decision !== 'verify') return decision;
  let response;
  let verified = false;
  try {
    response = await verify(directory);
    verified = quotaUsable(response);
  } catch {
    /* No provider payload crosses this boundary. */
  }
  const event = await update(directory, async state => {
    if (state.lease !== lease) return null;
    const expired = now() >= state.leaseUntil;
    state.leaseUntil = 0;
    delete state.lease;
    if (state.changed || (await generation(directory)) !== marker) {
      state.changed = true;
      return null;
    }
    if (expired) {
      // A targeted request remains pending. A late shared answer must
      // trigger fresh evidence for every waiting session.
      if (!state.target) state.changed = true;
      return null;
    }
    if (state.target) delete state.tasks[id].recheck;
    state.sample = { verified, category: verified ? 'usable' : response?.success ? 'quota' : ['auth', 'storage', 'temporary', 'rate_limited'].includes(response?.failureKind) ? response.failureKind : 'unknown', windows: ['currentSession', 'allModels'].map(name => response?.usage?.[name]?.percentage).map(value => (Number.isFinite(value) ? value : null)) };
    // Targeted checks have a separate audience. Preserve both the next
    // shared poll and deadlines that became due while this call was in flight.
    state.sharedCheckedAt ??= state.checkedAt;
    state.checkedAt = now();
    if (response?.success) state.lastSuccessfulProbe = state.checkedAt;
    if (!state.target) {
      state.sharedCheckedAt = state.checkedAt;
      state.nextCheck = state.checkedAt + recheckMs;
    }
    state.generation++;
    const pending = Object.keys(state.tasks)
      .filter(key => !state.tasks[key].claimed && (!state.target || key === state.target))
      .sort();
    if (verified)
      pending.forEach((key, index) => {
        state.tasks[key].ready = now() + index * 250;
      });
    return { event: 'codex_access_check', generation: state.generation, waiting: pending.length, verified };
  });
  if (event) await log(JSON.stringify(event));
  return event?.verified ? checkWait(directory, id, { verify, now, log }) : 'waiting';
}

export async function waitForCodexAccess({ sessionId, iteration, waitMs, log, resetKnown = true, restore = false, onRestore, env = process.env, directory = recoveryDirectory(env), sleep = interruptibleSleep, verify }) {
  const session = [env.HIVE_MIND_PARENT_SESSION_ID?.replace(/(?:-resume-\d+)+$/, ''), sessionId].find(value => uuid.test(value));
  if (restore && !session) return 'none';
  let id = (session || randomUUID()) + '.' + iteration;
  if (restore) {
    // The container command predates recursive auto-resumes. The latest
    // iteration supersedes earlier claims for this same logical task.
    const { tasks } = await readState(directory);
    let latest = iteration;
    for (const key of Object.keys(tasks)) {
      if (!key.startsWith(session + '.')) continue;
      const attempt = Number(key.slice(session.length + 1));
      if (Number.isSafeInteger(attempt) && attempt > latest) latest = attempt;
    }
    id = session + '.' + latest;
    if (!tasks[id]) return 'none';
    onRestore?.(latest);
  }
  const operator = !env.HIVE_MIND_PARENT_SESSION_ID && !env.CODEX_AUTH_HOME && !isRoutedCodex(env);
  if (operator) await reconcileOperatorAuth({ initialize: true });
  if (isRoutedCodex(env) && !env.HIVE_MIND_PARENT_SESSION_ID) await (await import('../lib/runtime/storage-directory.mjs')).prepareStorageDirectory(directory);
  if (!restore) await registerWait(directory, id, Date.now() + waitMs, Date.now(), resetKnown ? Date.now() + waitMs : null);
  let lastCheck;
  const { emitSolveProgress } = await import('../lib/cli/solve/progress.mjs');
  for (;;) {
    if (operator) await reconcileOperatorAuth();
    const decision = await checkWait(directory, id, { verify, log });
    if (decision !== 'waiting') {
      if (restore && decision === 'resume') emitSolveProgress({ phase: 'resuming', provider: 'codex', reason: 'verified-access' });
      return decision;
    }
    // Each waiter reports the elected verifier's result, even when the
    // process that performed the check belongs to a different task.
    const state = await readState(directory);
    const wait = state.tasks[id];
    if (wait && !wait.claimed && lastCheck !== state.checkedAt) {
      lastCheck = state.checkedAt;
      const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);
      emitSolveProgress({ phase: 'verifying', provider: 'codex', reason: state.sample?.category || 'usage-limit', since: iso(wait.since), resetAt: iso(wait.resetAt), nextCheck: iso(state.nextCheck), lastSuccessfulProbe: iso(state.lastSuccessfulProbe), timezone: 'UTC' });
    }
    if ((await sleep(pollMs)).interrupted) return 'interrupted';
  }
}

// A restarted task may reach solve with its original command line. Reattach
// before tool validation, repository mutation or an iteration increment.
export async function restoreCodexWait(argv, log, safeExit) {
  let iteration = Number(argv.autoResumeIteration || 0);
  const decision = await waitForCodexAccess({
    sessionId: argv.resume,
    iteration,
    log,
    restore: true,
    onRestore: latest => {
      iteration = latest;
    },
  });
  if (decision === 'resume') argv.autoResumeIteration = iteration + 1;
  else if (decision !== 'none') await safeExit(decision === 'duplicate' ? 0 : 130, 'Codex wait cancelled or already claimed');
}

// A manager must never consume a worker's one-shot resume claim.
export async function inspectQuotaWaits(directory = recoveryDirectory()) {
  const { generation, checkedAt, nextCheck, tasks, sample } = await readState(directory);
  const rows = Object.entries(tasks).filter(([key]) => uuid.test(key.split('.')[0]));
  return { source: isRoutedCodex(process.env) ? 'router' : process.env.CODEX_AUTH_HOME ? 'selected' : 'shared', generation, checkAgeMs: checkedAt ? Date.now() - checkedAt : null, nextCheck, sample, pending: rows.filter(([, task]) => !task.claimed).map(([key]) => key.split('.')[0]), claimed: rows.filter(([, task]) => task.claimed).length };
}

export async function requestQuotaRecheck(session, directory = recoveryDirectory()) {
  if (!uuid.test(session)) throw new Error('Expected a session UUID');
  return update(directory, state => {
    const key = Object.keys(state.tasks)
      .filter(key => key.startsWith(session + '.'))
      .sort((a, b) => Number(b.split('.')[1]) - Number(a.split('.')[1]))[0];
    const task = state.tasks[key];
    if (!task || task.claimed || task.ready != null || task.recheck) return false;
    task.recheck = true;
    return true;
  });
}
