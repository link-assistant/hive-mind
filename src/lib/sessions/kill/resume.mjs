/**
 * Automatic recovery of a killed working session (issue #2134).
 *
 * `--on-session-kill=resume` (env `HIVE_MIND_ON_SESSION_KILL`) asks for a new
 * working session to be started when the previous one was killed by the kernel
 * (out of memory), by a full disk, or by a forced kill. This module performs
 * that restart, and — just as importantly — reports it: the caller puts the
 * returned facts into the Telegram completion message AND into the pull request
 * notice, so a reader of either surface knows a recovery session exists.
 *
 * The restart is bounded by `--session-kill-resume-attempts` (default 5), so a
 * job that reliably runs the host out of memory cannot storm the queue.
 *
 * Issue #2189 made `resume` the default: a killed session that is only ever
 * *offered* for resume is a session nobody resumes. `--on-session-kill=report`
 * turns everything below back off, and `planKillRecovery` still returns
 * `reason: 'policy-report'` in that case.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2134
 * @see https://github.com/link-assistant/hive-mind/issues/2189
 */

import { reserveRecovery } from './admission.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import fs from 'node:fs/promises';
import { recoveryBlocked } from '../../../recovery/ownership.mjs';
import { readLastSessionIdFromLog, planKilledSessionResume } from '../resume.mjs';
import { resolveOnSessionKillPolicy, resolveSessionKillResumeAttempts, pickSessionKillResumeDelayMs, shouldResumeKilledSession, ON_SESSION_KILL_RESUME } from './policy.mjs';
import { argvFromSessionArgs } from '../monitor/kill-sections.mjs';
import { formatKillResumeSection } from './diagnostics.mjs';
import { resumeKilledSessionInPlace } from './resume.in-place.mjs';
import { FRESH_RESUME_OUTCOMES, resolveFreshRecoveryCommand } from './resume.fresh-session.mjs';
import { isDiskRefusedRecovery, relaunchDiskRefusedRecovery, requiredDiskBytes } from './resume.disk-retry.mjs';
import { detectFailedInPlaceStart, relaunchFailedInPlaceStart } from './resume.start-failure.mjs';

/** Field recording how many automatic recovery sessions this session produced. */
export const KILL_RESUME_ATTEMPTS_FIELD = 'killRecoveryAttempts';

/** Default wait used before a recovery starts; replaced in tests. */
export const sleepBeforeRecovery = interruptibleDelay;

/**
 * Decide whether a killed session should be auto-resumed, and with which
 * command. Pure — no process is started here, so the decision is testable on
 * its own and the caller can report a skipped resume just as precisely.
 *
 * @param {Object} options
 * @param {Object} options.sessionInfo - Persisted session info
 * @param {string|null} [options.logPath] - Working-session log to scan for the tool session id
 * @param {boolean} options.killed - The completion outcome is a kill
 * @param {Object} [options.env]
 * @param {boolean} [options.verbose]
 * @param {Function} [options.readLastSessionId] - Override for tests
 * @returns {Promise<{shouldResume: boolean, reason: string, policy: string, command: Object|null, attempt: number, maxAttempts: number, lastSessionId: string|null}>}
 */
export async function planKillRecovery({ sessionInfo = {}, logPath = null, killed = false, env = process.env, verbose = false, readLastSessionId = readLastSessionIdFromLog } = {}) {
  const argv = argvFromSessionArgs(sessionInfo?.args);
  const policy = resolveOnSessionKillPolicy({ argv, env, sessionInfo, verbose });
  const maxAttempts = resolveSessionKillResumeAttempts({ argv, env });
  const attempts = Number.isFinite(sessionInfo?.[KILL_RESUME_ATTEMPTS_FIELD]) ? sessionInfo[KILL_RESUME_ATTEMPTS_FIELD] : 0;
  const base = { shouldResume: false, policy, command: null, attempt: attempts, maxAttempts, lastSessionId: null };

  if (!shouldResumeKilledSession({ policy, killed })) {
    return { ...base, reason: killed ? 'policy-report' : 'not-killed' };
  }
  if (sessionInfo?.stopPending || sessionInfo?.stopRequestedByUser === true) {
    // A `/stop` is a kill the operator asked for; restarting it would fight them.
    return { ...base, reason: 'stopped-by-user' };
  }

  if (['fix', 'task'].includes(sessionInfo.command)) {
    const { retainedFixCommand, retainedTaskCommand } = await import('../pause.mjs');
    const build = sessionInfo.command === 'fix' ? retainedFixCommand : retainedTaskCommand;
    const retained = await build(sessionInfo, logPath || sessionInfo.logPath, { automatic: true });
    if (retained?.blocked) return { ...base, reason: 'task-checkpoint-unverified' };
    if (retained) {
      if (attempts >= maxAttempts) return { ...base, reason: 'max-attempts-reached' };
      return { ...base, reason: 'ready', shouldResume: true, command: retained.launch, lastSessionId: retained.lastSessionId, attempt: attempts + 1 };
    }
  }
  const lastSessionId = await readLastSessionId(logPath, { verbose });
  const plan = planKilledSessionResume({ sessionInfo, lastSessionId, attempts, maxAttempts });
  return { ...base, shouldResume: plan.resumable, reason: plan.reason, command: plan.command, attempt: plan.attempt, lastSessionId: lastSessionId || null };
}

/**
 * Execution UUIDs whose start-command logs precede a recovery session's own
 * (issue #2408). An in-place resume keeps its UUID and adds nothing.
 *
 * @param {Object} sessionInfo - The killed session's info
 * @param {string|null} nextExecutionUuid - The recovery session's execution UUID
 * @returns {string[]}
 */
export function collectPreviousExecutionUuids(sessionInfo, nextExecutionUuid) {
  const chain = Array.isArray(sessionInfo?.previousExecutionUuids) ? sessionInfo.previousExecutionUuids.filter(Boolean) : [];
  const current = sessionInfo?.executionUuid || null;
  if (current && current !== nextExecutionUuid && !chain.includes(current)) chain.push(current);
  return chain;
}

/**
 * Start the recovery working session decided by {@link planKillRecovery}.
 *
 * Two ways in, in order of preference:
 *
 *   1. **Same container** (issue #2189) — `$ --resume` re-enters the killed
 *      session's own filesystem, so the clone, the caches and the half-finished
 *      branch survive. See `./resume.in-place.mjs` for the
 *      cases that are deliberately excluded.
 *   2. **A fresh isolated run** — the original behaviour, used whenever (1) is
 *      not available or refuses. Correct, just more expensive.
 *
 * Either way the new session is tracked like any other, so it reports its own
 * completion (and, if it is killed too, its own diagnosis) through the normal
 * path.
 *
 * @param {Object} options
 * @param {string} options.sessionName - The killed session's name
 * @param {Object} options.sessionInfo - Persisted session info
 * @param {Object} options.plan - Result of planKillRecovery()
 * @param {Object} options.runner - Isolation runner (executeWithIsolation/generateSessionId)
 * @param {Function} options.trackSession - Tracker for the new session
 * @param {Function} [options.persistSnapshot] - Persist the attempt counter
 * @param {Object} [options.env] - Source of `HIVE_MIND_SESSION_KILL_RESUME_DELAY`
 * @param {Function} [options.sleep] - Waits the random pre-launch delay (issue #2498)
 * @param {Function} [options.random] - Test seam for the delay
 * @param {Object} [options.snapshotGuard] - Test seams for the snapshot disk guard (issue #2889)
 * @param {Function} [options.resolveFreshCommand] - Picks the fresh-run command (issue #2888)
 * @param {string|null} [options.skipInPlace] - Why the in-place path is skipped: the last in-place start never ran its command (issue #2887)
 * @param {boolean} [options.verbose]
 * @returns {Promise<{resumed: boolean, reason: string, sessionId: string|null, display: string|null, inPlace: boolean, delayMs: number, freshResume: string|null}>}
 */
export async function startKillRecoverySession({ sessionName, sessionInfo, plan, recoveryAdmission, runner, others = [], trackSession, persistSnapshot = null, env = process.env, sleep = sleepBeforeRecovery, random, onLifecycle = async () => {}, snapshotGuard = {}, resolveFreshCommand = resolveFreshRecoveryCommand, skipInPlace = null, verbose = false } = {}) {
  let delayMs = 0;
  let reservation;
  const notify = async event => {
    try {
      await onLifecycle(event);
    } catch (error) {
      console.warn(`[session-recovery] Lifecycle publication failed: ${error?.message || error}`);
    }
  };
  const fail = reason => ({ resumed: false, reason, sessionId: null, display: plan?.command?.display || null, inPlace: false, delayMs });
  if (!plan?.shouldResume || !plan.command) return fail(plan?.reason || 'no-plan');
  if (!runner || typeof runner.executeWithIsolation !== 'function' || typeof runner.generateSessionId !== 'function') return fail('no-isolation-runner');
  if (typeof trackSession !== 'function') return fail('no-tracker');
  const backend = sessionInfo?.isolationBackend || null;
  if (!backend) return fail('no-isolation-backend');

  try {
    // Issue #2498: one OOM event may have killed several sessions at once.
    // Restarting them all in the same second rushes the same memory, CPUs and
    // API again, so each recovery waits its own random delay first. The monitor
    // keeps the session in flight meanwhile, so no other tick launches it too.
    delayMs = pickSessionKillResumeDelayMs({ argv: argvFromSessionArgs(sessionInfo?.args), env, random });
    if (recoveryAdmission) {
      const first = !sessionInfo.recoveryWait;
      reservation = await reserveRecovery(sessionInfo, plan.attempt, delayMs, recoveryAdmission, verbose);
      if (sessionInfo.stopPending || sessionInfo.stopRequestedByUser) return fail('stopped-by-user');
      if (!reservation.startReserved) {
        if (!reservation.pending) {
          delete sessionInfo.recoveryWait;
          await notify({ phase: 'failed', attempt: plan.attempt, reason: reservation.reason });
          return fail('memory-headroom');
        }
        await persistSnapshot?.();
        await notify({ phase: 'waiting', attempt: plan.attempt, ...(first && { delayMs }), reason: reservation.reason });
        return fail('recovery-pending');
      }
      delete sessionInfo.recoveryWait;
      if (sessionInfo.stopPending || sessionInfo.stopRequestedByUser || recoveryAdmission.signal?.aborted) return fail('stopped-by-user');
    } else await notify({ phase: 'waiting', attempt: plan.attempt, delayMs });
    if (!recoveryAdmission && delayMs > 0) {
      if (verbose) console.log(`[VERBOSE] Session ${sessionName}: waiting ${Math.round(delayMs / 1000)}s before starting the recovery session, so recoveries from one event do not start together (issue #2498)`);
      await sleep(delayMs);
    }
    // A /stop can arrive while this session is waiting. Recheck the mutable
    // tracked record before either resume path so cancellation wins (#2498).
    const stopped = async () => {
      await notify({ phase: 'stopped', attempt: plan.attempt, reason: 'Stopped before launch by the operator.' });
      return fail('stopped-by-user');
    };
    const cancelled = () => sessionInfo.stopPending || sessionInfo.stopRequestedByUser || recoveryAdmission?.signal?.aborted;
    if (cancelled()) return stopped();
    if (backend === 'docker' && runner.checkDockerDiskSpace) {
      const { waitForRecoveryVolumes } = await import('../../docker/recovery-volumes.mjs');
      const { ok, blocked } = await waitForRecoveryVolumes({ ...snapshotGuard, signal: recoveryAdmission?.signal, sessionInfo, runner, attempt: plan.attempt, notify, minimumBytes: requiredDiskBytes(sessionInfo), verbose });
      if (cancelled()) return stopped();
      if (!ok) {
        await notify({ phase: 'failed', attempt: plan.attempt, reason: 'Recovery blocked by ' + blocked.map(v => v.volume + ' ' + v.reason).join(', ') });
        return fail('recovery-volume-unavailable');
      }
    }
    if (sessionInfo.containerResourceLimits?.requested?.memoryPolicy?.attempt) {
      const { checkRecoveryMemory } = await import('../../docker/task-memory.mjs');
      const admission = await checkRecoveryMemory(sessionInfo.containerResourceLimits);
      if (cancelled()) return stopped();
      sessionInfo.recoveryMemory = admission;
      if (!admission.ok) {
        if (recoveryAdmission && !admission.exhausted) {
          sessionInfo.recoveryWait = { attempt: plan.attempt, notBefore: Date.now() };
          await persistSnapshot?.();
          await notify({ phase: 'waiting', attempt: plan.attempt, reason: admission.reason });
          return fail('recovery-pending');
        }
        await notify({ phase: 'failed', attempt: plan.attempt, reason: admission.reason });
        return fail('memory-headroom');
      }
    }
    await notify({ phase: 'launching', attempt: plan.attempt });
    // Preferred path: re-enter the container the work already happened in.
    const previousLogBytes = sessionInfo?.logPath
      ? await fs
          .stat(sessionInfo.logPath)
          .then(stat => stat.size)
          .catch(() => null)
      : null;
    const check = async () => {
      const blocked = await recoveryBlocked({ sessionName, sessionInfo, runner, others });
      if (blocked && !sessionInfo.stopRequestedByUser) await notify({ phase: 'failed', attempt: plan.attempt, reason: 'Recovery skipped because ' + blocked });
      return blocked || sessionInfo.stopPending || sessionInfo.stopRequestedByUser || recoveryAdmission?.signal?.aborted;
    };
    if (await check()) return sessionInfo.stopRequestedByUser ? stopped() : fail('task-active');
    const inPlace = skipInPlace ? { resumed: false, reason: 'previous-in-place-start-failed', error: skipInPlace, sessionId: null, executionUuid: null, mode: null } : await resumeKilledSessionInPlace({ sessionName, sessionInfo, plan, runner, notify, snapshotGuard, signal: recoveryAdmission?.signal, verbose });
    let newSessionId = inPlace.sessionId;
    let executionUuid = inPlace.executionUuid;
    let logPath = inPlace.resumed ? sessionInfo?.logPath || null : null;
    let containerFilesystemStartBytes = null;
    let containerResourceLimits = sessionInfo?.containerResourceLimits || null;
    let launchCommand = plan.command;
    let freshResume = null;

    if (!inPlace.resumed) {
      if (sessionInfo.privateCodex) return fail('private-resume-unverified');
      if (inPlace.reason === 'capacity') {
        sessionInfo.recoveryWait = { attempt: plan.attempt, notBefore: Date.now() };
        await persistSnapshot?.();
        await notify({ phase: 'waiting', attempt: plan.attempt, reason: inPlace.error });
        return fail('recovery-pending');
      }
      if (inPlace.reason === 'stopped-by-user') return stopped();
      if (sessionInfo.stopRequestedByUser) return stopped();
      if (inPlace.reason === 'resume-unconfirmed') {
        await notify({ phase: 'failed', attempt: plan.attempt, reason: inPlace.error });
        return fail(inPlace.reason);
      }
      if (plan.command.retainedTask) {
        await notify({ phase: 'failed', attempt: plan.attempt, reason: 'The /task checkpoint requires the original container. ' + (inPlace.error || inPlace.reason) });
        return fail('task-container-required');
      }
      if (plan.command.retainedFix) {
        await notify({ phase: 'failed', attempt: plan.attempt, reason: 'The /fix checkpoint requires the original container. ' + (inPlace.error || inPlace.reason) });
        return fail('fix-container-required');
      }
      if (sessionInfo.retainedHead || sessionInfo.worker?.ahead > 0) {
        await notify({ phase: 'failed', attempt: plan.attempt, reason: 'Unpushed commits require the original workspace. A fresh clone cannot restore them.' });
        return fail('unpushed-workspace-required');
      }
      if (inPlace.unverifiedDisk || inPlace.reason === 'container-unverified') {
        await notify({ phase: 'failed', attempt: plan.attempt, reason: inPlace.error });
        return fail(inPlace.unverifiedDisk ? 'disk-unverified' : inPlace.reason);
      }
      if (inPlace.error) await notify({ phase: 'launching', attempt: plan.attempt, reason: `${inPlace.error} Starting a fresh isolated session.` });
      // Issue #2888: a new container resumes only a tool session it can reach.
      const fresh = await resolveFreshCommand({ sessionName, sessionInfo, command: plan.command, runner, verbose });
      launchCommand = fresh?.command || plan.command;
      freshResume = fresh?.outcome || null;
      if (fresh?.outcome === FRESH_RESUME_OUTCOMES.DROPPED) await notify({ phase: 'launching', attempt: plan.attempt, reason: fresh.detail });
      else if (fresh?.detail) console.log(`[session-kill-resume] ${sessionName}: ${fresh.detail}`);
      newSessionId = runner.generateSessionId();
      const tool = sessionInfo?.tool || 'claude';
      if (await check()) return sessionInfo.stopRequestedByUser ? stopped() : fail('task-active');
      const result = await runner.executeWithIsolation(launchCommand.binary || sessionInfo?.command || 'solve', launchCommand.args, { backend, sessionId: newSessionId, requesterUserId: sessionInfo.requesterUserId, controllerLaunch: true, privateCodex: sessionInfo.privateCodex, previousExecutionUuid: sessionInfo.executionUuid, tool, verbose, killRecovery: true, rootSessionName: sessionInfo.rootSessionName || sessionName, containerResourceLimits: sessionInfo?.containerResourceLimits?.requested || null });
      if (result?.capacity) {
        sessionInfo.recoveryWait = { attempt: plan.attempt, notBefore: Date.now() };
        await persistSnapshot?.();
        await notify({ phase: 'waiting', attempt: plan.attempt, reason: result.error });
        return fail('recovery-pending');
      }
      if (!result?.success) {
        await notify({ phase: 'failed', attempt: plan.attempt, reason: result?.error || 'Automatic recovery could not start a fresh isolated session.' });
        return fail('start-failed');
      }
      executionUuid = result.executionUuid || null;
      logPath = result.logPath || null;
      containerFilesystemStartBytes = Number.isFinite(result.containerFilesystemStartBytes) ? result.containerFilesystemStartBytes : null;
      containerResourceLimits = result.containerResourceLimits || null;
    }

    const recoveryStartedAt = new Date().toISOString();
    const containerName = backend === 'docker' ? inPlace.containerName || newSessionId : undefined;
    const recoveryNote = inPlace.resumed ? `Resume accepted (${inPlace.mode || 'mode unknown'}) in ${containerName}.` : backend === 'docker' ? `In-place resume unavailable (${inPlace.reason}). Fresh container ${containerName} uses published work. Unpushed edits and caches may remain only in ${sessionInfo.dockerContainerName || sessionName}.` : null;
    sessionInfo.recoveryContext = { ...sessionInfo.recoveryContext, note: recoveryNote, restart: `⚠️ Working session restarted automatically (recovery ${plan.attempt}/${plan.maxAttempts}).` };
    trackSession(
      newSessionId,
      {
        ...sessionInfo,
        observedContainerId: undefined,
        adoptedDocker: undefined,
        worker: undefined,
        containerName,
        dockerContainerName: containerName,
        sessionNameHistory: [...new Set([...(sessionInfo.sessionNameHistory || []), sessionInfo.dockerContainerName || sessionName])],
        killRecoveryContainerName: undefined,
        ...(!inPlace.resumed ? { livePullRequest: undefined, launchedAt: recoveryStartedAt, containerSeenAt: undefined, solveProgress: undefined } : {}),
        startTime: new Date(recoveryStartedAt),
        killRecoveryStartedAt: recoveryStartedAt,
        killRecoveryLogStartBytes: inPlace.resumed ? previousLogBytes : 0,
        explicitResumeLogStartBytes: undefined,
        logPath,
        // Completion and tool-id caches describe the previous attempt.
        solveDecision: undefined,
        completionNotifiedAt: undefined,
        terminalObservation: undefined,
        stopOutcome: undefined,
        hostHeartbeat: undefined,
        hostInterruption: undefined,
        launchGate: undefined,
        completionDelivery: undefined,
        completionExitCode: undefined,
        completionStatus: undefined,
        lastToolSessionId: undefined,
        recoveryLifecycle: sessionInfo.recoveryLifecycle ? { ...sessionInfo.recoveryLifecycle, kind: 'container', attempt: plan.attempt, startedAt: recoveryStartedAt, lastBytes: inPlace.resumed ? previousLogBytes : 0, lastOutputAt: null } : undefined,
        sessionId: newSessionId,
        args: ['fix', 'task'].includes(sessionInfo.command) ? [...sessionInfo.args] : [...launchCommand.args],
        // Carry the counter forward so attempt N+1 is bounded by the same cap,
        // and remember what this session is recovering from for its own report.
        [KILL_RESUME_ATTEMPTS_FIELD]: plan.attempt,
        ...(plan.diskDeferrals !== undefined && { killRecoveryDiskDeferrals: plan.diskDeferrals }),
        killRecoveryResumed: true,
        killRecoveryOfSession: sessionName,
        // Issue #2301: the Telegram message keeps naming the session the work
        // was started with, however many recovery sessions follow.
        rootSessionName: sessionInfo?.rootSessionName || sessionName,
        rootStartTime: sessionInfo?.rootStartTime || sessionInfo?.startTime || null,
        // A resumed execution keeps its UUID; a fresh launch gets a new one, and
        // inheriting the dead session's would make `$ --status` answer about the
        // wrong execution until the monitor happened to correct it.
        executionUuid,
        // Issue #2408: a fresh launch writes a new start-command log, so keep the
        // earlier executions' UUIDs to let the report point at the whole log chain.
        previousExecutionUuids: collectPreviousExecutionUuids(sessionInfo, executionUuid),
        killRecoveryInPlace: inPlace.resumed,
        killRecoveryResumeMode: inPlace.mode || null,
        // Issue #2889: the snapshot images behind this execution, removed once
        // the task's last container is removed.
        killRecoverySnapshotImages: inPlace.resumed && inPlace.snapshotImage ? [...(sessionInfo?.killRecoverySnapshotImages || []), inPlace.snapshotImage] : sessionInfo?.killRecoverySnapshotImages,
        oomEventObservedAt: undefined,
        memoryKillBaseline: inPlace.resumed ? sessionInfo.memoryReports?.at(-1)?.kills : 0,
        dockerBackendGoneFirstSeenAt: undefined,
        // The recovery session has not been recovered itself (yet) (#2408).
        killRecoverySessionId: undefined,
        containerFilesystemStartBytes,
        containerResourceLimits,
        // Issue #2408: a snapshot resume starts a new, empty writable layer;
        // what the execution already wrote counts against the same disk limit.
        // The new container's own usage is measured afresh by the monitor.
        containerFilesystemInheritedBytes: inPlace.resumed && Number.isFinite(inPlace.containerFilesystemInheritedBytes) ? inPlace.containerFilesystemInheritedBytes : undefined,
        containerFilesystemLastBytes: undefined,
        containerFilesystemLastObservedAt: undefined,
      },
      verbose
    );

    if (sessionInfo) {
      sessionInfo[KILL_RESUME_ATTEMPTS_FIELD] = plan.attempt;
      if (plan.diskDeferrals !== undefined) sessionInfo.killRecoveryDiskDeferrals = plan.diskDeferrals;
      // Persisted with the counter, so a repeated completion finds it (#2408).
      sessionInfo.killRecoverySessionId = newSessionId;
      // Issue #2889: a docker-start resume runs in this very container, which
      // the killed session's completion must therefore not remove.
      sessionInfo.killRecoveryContainerName = inPlace.resumed ? inPlace.containerName || null : null;
    }
    if (typeof persistSnapshot === 'function') {
      try {
        persistSnapshot();
      } catch {
        // Persisting the counter is best effort; the recovery session is started.
      }
    }

    if (verbose) {
      const how = inPlace.resumed ? `resumed in place (${inPlace.mode || 'unknown mode'})` : `started fresh (in-place resume skipped: ${inPlace.reason})`;
      console.log(`[VERBOSE] Session ${sessionName} ended; recovery session ${newSessionId} ${how} (attempt ${plan.attempt}/${plan.maxAttempts}): ${launchCommand.display}`);
    }
    await notify({ phase: 'launching', stage: 'accepted', reason: recoveryNote, attempt: plan.attempt, nextSession: newSessionId, executionUuid });
    return { resumed: true, reason: inPlace.resumed ? inPlace.reason : 'started', sessionId: newSessionId, executionUuid, display: launchCommand.display, inPlace: inPlace.resumed, delayMs, freshResume };
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not start recovery session for ${sessionName}: ${error?.message || error}`);
    }
    await notify({ phase: 'failed', attempt: plan.attempt, reason: error?.message || 'Automatic recovery could not start.' });
    return fail('start-error');
  } finally {
    reservation?.releaseStartReservation?.();
  }
}

/**
 * Plan and, when the policy asks for it, perform the recovery in one call.
 * Never throws — a failed recovery must still leave a correct kill report.
 *
 * @param {Object} options - See planKillRecovery() and startKillRecoverySession()
 * @returns {Promise<{resumed: boolean, reason: string, policy: string, sessionId: string|null, display: string|null, attempt: number, maxAttempts: number, inPlace: boolean}>}
 */
export async function recoverKilledSession({ reuseAttempt, diskDeferrals, sessionName, sessionInfo, recoveryAdmission, logPath = null, killed = false, env = process.env, runner = null, others = [], trackSession = null, persistSnapshot = null, sleep = sleepBeforeRecovery, random, onLifecycle, snapshotGuard = {}, resolveFreshCommand, skipInPlace = null, verbose = false, readLastSessionId = readLastSessionIdFromLog } = {}) {
  // Issue #2408: one kill gets one recovery. A completion that runs again for
  // the same session (an overlapping monitor tick, a bot restart between the
  // launch and the completion latch) must report the session already started,
  // not spend another attempt — or, with the budget spent, report "failed".
  const existing = sessionInfo?.killRecoverySessionId || null;
  if (existing) {
    const argv = argvFromSessionArgs(sessionInfo?.args);
    const attempt = Number.isFinite(sessionInfo?.[KILL_RESUME_ATTEMPTS_FIELD]) ? sessionInfo[KILL_RESUME_ATTEMPTS_FIELD] : 1;
    if (verbose) console.log(`[VERBOSE] Session ${sessionName} already started recovery session ${existing}; not starting another (issue #2408)`);
    return { resumed: true, reason: 'already-recovered', policy: resolveOnSessionKillPolicy({ argv, env, sessionInfo }), sessionId: existing, display: null, attempt, maxAttempts: resolveSessionKillResumeAttempts({ argv, env }), inPlace: false };
  }
  let plan;
  try {
    const planning = Number.isSafeInteger(reuseAttempt) && reuseAttempt > 0 ? { ...sessionInfo, [KILL_RESUME_ATTEMPTS_FIELD]: reuseAttempt - 1 } : sessionInfo;
    plan = await planKillRecovery({ sessionInfo: planning, logPath, killed, env, verbose, readLastSessionId });
  } catch (error) {
    if (verbose) console.log(`[VERBOSE] Could not plan kill recovery for ${sessionName}: ${error?.message || error}`);
    return { resumed: false, reason: 'plan-error', policy: ON_SESSION_KILL_RESUME, sessionId: null, display: null, attempt: 0, maxAttempts: 0, inPlace: false };
  }

  if (!plan.shouldResume) {
    if (verbose) console.log(`[VERBOSE] Session ${sessionName}: no recovery session started (policy=${plan.policy}, reason=${plan.reason}, attempt ${plan.attempt}/${plan.maxAttempts})`);
    return { resumed: false, reason: plan.reason, policy: plan.policy, sessionId: null, display: plan.command?.display || null, attempt: plan.attempt, maxAttempts: plan.maxAttempts, inPlace: false };
  }

  if (diskDeferrals !== undefined) plan.diskDeferrals = diskDeferrals;
  const started = await startKillRecoverySession({ sessionName, sessionInfo, plan, recoveryAdmission, runner, others, trackSession, persistSnapshot, env, sleep, random, onLifecycle, snapshotGuard, resolveFreshCommand, skipInPlace, verbose });
  return { resumed: started.resumed, reason: started.reason, policy: plan.policy, sessionId: started.sessionId, executionUuid: started.executionUuid, display: started.display, attempt: plan.attempt, maxAttempts: plan.maxAttempts, inPlace: started.inPlace === true };
}

/**
 * Completion-time entry point: recover the killed session and render the
 * Telegram section describing what was started, in one call — the monitor is at
 * its `max-lines` budget and this keeps the two facts (what happened, what is
 * said about it) together.
 *
 * @param {Object} options - See recoverKilledSession(); plus `locale`, the
 *   session's `exitCode` and `diskRetry` test seams (issue #2888)
 * @returns {Promise<{recovery: Object, section: string}>}
 */
export async function runKillRecoveryForCompletion({ locale = null, exitCode = null, diskRetry = {}, ...options } = {}) {
  // Issue #2888: a recovery session solve refused for disk space did no work;
  // relaunch it under the same attempt once the space is back.
  // Issue #2887: an in-place recovery that exited 126/127 never ran its command;
  // the kill it was recovering from gets a fresh recovery under the same attempt.
  const startFailure = detectFailedInPlaceStart({ sessionInfo: options.sessionInfo, exitCode });
  let recovery;
  if (isDiskRefusedRecovery({ sessionInfo: options.sessionInfo, exitCode })) recovery = await relaunchDiskRefusedRecovery({ ...options, ...diskRetry, recover: recoverKilledSession });
  else if (startFailure) recovery = await relaunchFailedInPlaceStart({ ...options, failure: startFailure, recover: recoverKilledSession });
  else recovery = await recoverKilledSession(options);
  const section = formatKillResumeSection({
    sessionId: recovery.resumed ? recovery.sessionId : null,
    attempt: recovery.attempt,
    maxAttempts: recovery.maxAttempts,
    locale,
  });
  return { recovery, section: recovery.resumed ? [section, recovery.executionUuid && recovery.executionUuid !== recovery.sessionId && `Recovery execution / log: ${recovery.executionUuid}`, options.sessionInfo?.recoveryContext?.note].filter(Boolean).join('\n') : section };
}
