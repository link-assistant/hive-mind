/* eslint-disable no-await-in-loop -- --wait-for-idle polls the state on an interval */
/**
 * Operator commands for a hive-telegram-bot instance (issue #4143):
 *
 *   hive-telegram-bot --status [--json]          what is running, queued, waiting
 *   hive-telegram-bot --drain [--drain-reason]   stop taking new tasks
 *   hive-telegram-bot --resume-intake            take new tasks again
 *   hive-telegram-bot --wait-for-idle [--wait-timeout s]
 *   hive-telegram-bot --state-migrate <version>  migrate persisted state
 *
 * They only read and write the durable bot state (`hive-mind-state.lino` and
 * its link-cli mirror) in the state directory, so they need no bot token and
 * work from the host when that directory is mounted, or with `docker exec`.
 * The running instance notices a drain within one publish interval and
 * acknowledges it; `--wait-for-idle` then waits for running tasks to finish.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/4143
 */

import { createBotStateStore } from './state-store.mjs';
import { parseBotStateVersion } from './state-migrations.mjs';
import { DEFAULT_STATE_HEARTBEAT_MS, DEFAULT_STATE_PUBLISH_INTERVAL_MS } from './instance-state.mjs';
import { interruptibleSleep } from '../../runtime/interruptible-sleep.mjs';
import { currentLockOwner, processIsAlive } from '../../runtime/state-lock.mjs';

const RUNNING_STATUSES = new Set(['running', 'started']);
const STARTING_STATUSES = new Set(['starting', 'resuming']);
const QUEUED_STATUSES = new Set(['queued', 'waiting']);

const ageMs = (at, now) => (at ? now - new Date(at).getTime() : Infinity);

/**
 * Summarize a bot state for people and scripts.
 * @returns {object} `{ instance: {alive, reason, ...}, intake, counts, idle, tasks }`
 */
export function describeInstanceState(state, { now = Date.now(), self = currentLockOwner(), isAlive = processIsAlive } = {}) {
  const instance = state.instance || {};
  const heartbeatMs = Number(instance.heartbeatMs ?? DEFAULT_STATE_HEARTBEAT_MS);
  const { launching = 0 } = instance;
  const validCount = Number.isSafeInteger(launching) && launching >= 0;
  const heartbeatAge = ageMs(instance.heartbeatAt, now);
  const invalidTiming = !Number.isSafeInteger(heartbeatMs) || heartbeatMs <= 0 || heartbeatAge < 0;
  let alive = true;
  let reason = 'heartbeat is fresh';
  if (!instance.startedAt) [alive, reason] = [false, 'no instance has published state yet'];
  else if (instance.stoppedAt) [alive, reason] = [false, `stopped at ${instance.stoppedAt}`];
  else if (invalidTiming) [alive, reason] = [false, 'invalid heartbeat timing'];
  else if (!Number.isFinite(heartbeatAge)) [alive, reason] = [false, 'no valid heartbeat'];
  else if (heartbeatAge > heartbeatMs * 3) [alive, reason] = [false, `no heartbeat for ${Math.round(heartbeatAge / 1000)}s`];
  else if (instance.hostname === self.hostname && (instance.pidNamespace ?? '') === (self.pidNamespace ?? '') && instance.pid && !isAlive(Number(instance.pid))) [alive, reason] = [false, `process ${instance.pid} is gone`];
  const tasks = Object.entries(state.tasks || {}).map(([id, task]) => ({ id, ...task }));
  const counts = { running: 0, paused: 0, waitingForMerge: 0, merging: 0, settled: 0, starting: 0, queued: 0, other: 0, launching: validCount ? launching : null, isolated: 0 };
  for (const task of tasks) {
    if (task.status === 'paused' || task.paused) counts.paused++;
    else if (task.status === 'waiting-for-merge') counts.waitingForMerge++;
    else if (task.status === 'merging') counts.merging++;
    else if (task.status === 'settled') counts.settled++;
    else if (RUNNING_STATUSES.has(task.status)) counts.running++;
    else if (STARTING_STATUSES.has(task.status)) counts.starting++;
    else if (QUEUED_STATUSES.has(task.status)) counts.queued++;
    else counts.other++;
    if (task.isolation && task.isolation !== 'none' && !task.paused && RUNNING_STATUSES.has(task.status)) counts.isolated++;
  }
  const intake = state.intake || { state: 'accepting' };
  const drainAcknowledged = intake.state === 'draining' && Boolean(instance.id && intake.acknowledgedAt) && intake.acknowledgedBy === instance.id && new Date(intake.acknowledgedAt) >= new Date(intake.requestedAt || 0);
  const busy = validCount ? counts.running + counts.paused + counts.waitingForMerge + counts.merging + counts.starting + launching : null;
  return {
    instance: { ...instance, alive, reason, invalidTiming, heartbeatAgeSeconds: Number.isFinite(heartbeatAge) ? Math.round(heartbeatAge / 1000) : null },
    intake: { ...intake, acknowledged: drainAcknowledged },
    counts,
    busy,
    idle: busy === 0,
    drained: alive && drainAcknowledged && busy === 0 && new Date(instance.updatedAt || 0) >= new Date(intake.acknowledgedAt || 0),
    tasks,
  };
}

const taskLine = task => {
  const what = [task.command && `/${task.commandAlias || task.command}`, task.resolvedIssueUrl || task.urlContext?.resolvedIssueUrl, task.url].filter(Boolean).join(' ');
  const where = task.isolation && task.isolation !== 'none' ? ` [${task.isolation}]` : '';
  const since = task.startedAt || task.createdAt;
  const waits = task.waitsFor?.length ? ` after ${task.waitsFor.map(target => target.label || target.url || target.itemId).join(', ')}` : '';
  return `  ${(task.status || 'unknown').padEnd(9)} ${what || task.id}${where}${task.sessionName ? ` (${task.sessionName})` : ''}${waits}${since ? ` since ${since}` : ''}`;
};

/** Human readable status. */
export function formatStatusText(description, { paths } = {}) {
  const { instance, intake, counts } = description;
  const lines = [];
  lines.push(instance.startedAt ? `Instance: ${instance.alive ? 'alive' : 'not running'} (${instance.reason}); pid ${instance.pid} on ${instance.hostname}, started ${instance.startedAt}${instance.version ? `, version ${instance.version}` : ''}` : `Instance: ${instance.reason}`);
  if (instance.heartbeatAt) lines.push(`Last update: ${instance.updatedAt || instance.heartbeatAt} (heartbeat ${instance.heartbeatAgeSeconds}s ago)`);
  let intakeLine = `Intake: ${intake.state}`;
  if (intake.state === 'draining') intakeLine += `${intake.reason ? ` (${intake.reason})` : ''}, requested ${intake.requestedAt}${intake.requestedBy ? ` by ${intake.requestedBy}` : ''}, ${intake.acknowledged ? `acknowledged ${intake.acknowledgedAt}` : 'not acknowledged yet'}`;
  lines.push(intakeLine);
  lines.push(`Tasks: ${counts.running} running (${counts.isolated} isolated), ${counts.paused} paused, ${counts.waitingForMerge} waiting for merge, ${counts.merging} merging, ${counts.settled} settled, ${counts.starting} starting, ${counts.launching ?? 'unknown'} launching, ${counts.queued} queued or waiting`);
  for (const task of description.tasks) lines.push(taskLine(task));
  lines.push(description.busy === null ? 'Unknown launch count. Cannot confirm idle.' : description.idle ? 'Idle: no running or starting tasks' : `Busy: ${description.busy} task(s) running or starting`);
  if (paths) lines.push(`State: ${paths.lino}`);
  return lines.join('\n');
}

/**
 * Run --status / --drain / --resume-intake / --wait-for-idle / --state-migrate.
 * @returns {Promise<number>} process exit code
 */
export async function runInstanceStateCommand(config, { store, env = process.env, now = () => Date.now(), out = text => console.log(text), err = text => console.error(text), pollMs = Number(env.HIVE_MIND_STATE_PUBLISH_INTERVAL_MS) || DEFAULT_STATE_PUBLISH_INTERVAL_MS, sleepImpl = interruptibleSleep, describe = describeInstanceState } = {}) {
  const stateStore = store ?? createBotStateStore({ env, verbose: config.verbose === true, log: text => err(`[bot-state] ${text}`) });
  const print = (description, extra = {}) => out(config.json ? JSON.stringify({ ...description, ...extra, paths: stateStore.paths }, null, 2) : formatStatusText(description, { paths: stateStore.paths }));
  const requestedBy = `${currentLockOwner().hostname}:${process.pid}`;

  if (config.stateMigrate !== undefined) {
    const targetVersion = parseBotStateVersion(config.stateMigrate);
    const result = await stateStore.update(
      (_, current) => {
        const { instance } = describe(current.state, { now: now() });
        if (instance.alive || (instance.startedAt && !instance.stoppedAt && instance.invalidTiming)) throw new Error('Stop the bot before manually migrating its state');
        return false;
      },
      { targetVersion }
    );
    const complete = !result.written || result.binaryWritten || result.binaryStore === 'unavailable';
    if (!complete) err('Bot state migration could not update the binary mirror. Run the same migration again to repair it.');
    if (config.json) out(JSON.stringify({ schemaVersion: result.schemaVersion, written: result.written, binaryWritten: result.binaryWritten ?? false, complete }, null, 2));
    else out(result.exists ? `Bot state schema ${result.schemaVersion}.` : 'No bot state to migrate.');
    return complete ? 0 : 1;
  }

  if (config.drain || config.resumeIntake) {
    const result = await stateStore.update(draft => {
      const at = new Date(now()).toISOString();
      if (config.resumeIntake) {
        if (draft.intake.state === 'accepting') return false;
        draft.intake = { state: 'accepting', resumedAt: at, resumedBy: requestedBy, previousRequest: draft.intake.requestedAt };
      } else if (draft.intake.state !== 'draining') {
        draft.intake = { state: 'draining', reason: config.drainReason || undefined, requestedAt: at, requestedBy, instanceId: draft.instance.id };
      } else if (config.drainReason && config.drainReason !== draft.intake.reason) {
        draft.intake.reason = config.drainReason;
      } else return false;
      return draft;
    });
    const description = describe(result.state, { now: now() });
    if (!config.waitForIdle) {
      if (!config.json) out(config.resumeIntake ? (result.written ? 'Intake resumed: the instance accepts new tasks again.' : 'Intake was already accepting new tasks.') : result.written ? 'Drain requested: the instance stops taking new tasks within one publish interval.' : 'The instance is already draining.');
      if (!description.instance.alive && !config.json) out(`Note: ${description.instance.reason}.`);
      print(description);
      return 0;
    }
  }

  if (config.waitForIdle) {
    const deadline = config.waitTimeout > 0 ? now() + config.waitTimeout * 1000 : Infinity;
    let last = '';
    for (;;) {
      const { state, consistent, errors, exists } = await stateStore.read({ lock: false, retries: 0 });
      const description = describe(state, { now: now() });
      const verified = exists && consistent !== false && !errors?.length;
      if ((!exists && !errors?.length) || (verified && !description.instance.alive)) {
        if (verified && description.instance.stoppedAt && description.idle) {
          print(description, { waited: 'stopped' });
          return 0;
        }
        err(`Cannot confirm idle from the last snapshot (${description.instance.reason}).`);
        print(description, { waited: 'unverified' });
        return 1;
      }
      if (verified && state.intake.state !== 'draining') {
        err('Intake is not draining; run with --drain to stop new tasks first.');
        print(description, { waited: 'not-draining' });
        return 1;
      }
      if (verified && description.drained) {
        if (!config.json) out('Idle: the drain is acknowledged and no task is running or starting.');
        print(description, { waited: 'idle' });
        return 0;
      }
      const progress = verified && description.busy !== null ? (description.intake.acknowledged ? `${description.busy} task(s) still running or starting` : 'waiting for the instance to acknowledge the drain') : 'waiting for a verified state snapshot';
      if (progress !== last && !config.json) err(progress);
      last = progress;
      if (now() >= deadline) {
        err(`Timed out after ${config.waitTimeout}s: ${progress}.`);
        print(description, { waited: 'timeout' });
        return 1;
      }
      if ((await sleepImpl(Math.min(pollMs, Math.max(0, deadline - now()))))?.interrupted) return 130;
    }
  }

  const result = await stateStore.read({ lock: false });
  const description = describe(result.state, { now: now() });
  if (!result.exists && !config.json) out(`No bot state in ${stateStore.paths.dir} yet.`);
  if (result.errors?.length && !config.json) err(result.errors.join('\n'));
  print(description, { source: result.source, schemaVersion: result.schemaVersion, consistent: result.consistent, binaryStore: result.binaryStore, errors: result.errors });
  return !result.exists && result.errors?.length ? 1 : 0;
}

export default { describeInstanceState, formatStatusText, runInstanceStateCommand };
