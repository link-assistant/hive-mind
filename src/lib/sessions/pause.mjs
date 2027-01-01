/** Lifecycle of tracked Docker tasks controlled from Telegram. */
import { sanitizeCredentialText } from '../logging/sanitize/credential-sanitization-core.mjs';
import { boundedProbe } from '../runtime/probe-deadline.mjs';
import { stat } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import { fixSolveHandoff, readLastSessionIdFromLog, stripResumeFlag } from './resume.mjs';
import { selectLastSessionId } from './resume.mjs';
import { partitionFixArgs } from '../cli/fix/args.mjs';
import { readLogMarkerLines, scanLogChunks } from '../logging/bounded-read.mjs';
import { getCarriedContainerDiskUsage, IN_PLACE_SKIP_REASONS, resumeKilledSessionInPlace } from './kill/resume.in-place.mjs';
import { isFormalAiTask } from '../formal-ai/sidecar.mjs';
import { hasUseRouterFlag } from '../router/isolation.mjs';
import { TASK_PAUSE_MARKER } from '../cli/tasks/pause-marker.mjs';
import { COMPLETION_STATE_FIELDS } from './completion-state.mjs';

export const isSessionPaused = info => info?.paused === true;
export const isStoppedDockerState = state => state === 'exited' || state === 'created';
export const isIndeterminateDockerState = state => !state || ['unknown', 'restarting', 'removing'].includes(state);

export function extractPauseWorkingDirectory(text) {
  const clean = stripVTControlCharacters(String(text || ''));
  const markers = [...clean.matchAll(/^(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?(?:\[\d{4}-\d\d-\d\dT[\d:.]+Z\]\s*\[INFO\]\s*)?(?:Creating temporary directory(?: for resumed session)?:|📂\s+Working directory:|[ \t]*Repository dir:)\s*(\/[^\r\n]+)$/gm)];
  return markers.at(-1)?.[1]?.trim() || null;
}

// A tool id from a previous --all pass can point to another checkout.
// Reset all child evidence at each handoff, even if delivery was delayed.
export async function retainedFixCommand(info, path, { automatic = false } = {}) {
  if (info.command !== 'fix' || !path || !Array.isArray(info.args)) return null;
  const parsed = partitionFixArgs(info.args);
  if (!parsed.repository || !parsed.mode || parsed.errors.length || parsed.dryRun || !parsed.runSolve || parsed.help || parsed.version) return null;
  let restore = null;
  let carry = '';
  await scanLogChunks(
    path,
    (chunk, { isLast }) => {
      const lines = (carry + chunk).split('\n');
      if (!isLast) carry = lines.pop().slice(-8192);
      for (const line of lines) {
        const marker = /^(?:\[[^\]]*\] )*\s*\[HIVE-MIND FIX CHECKPOINT\] ([a-f0-9-]{36}) ([a-f0-9-]{36}|-) (\S+)\s*$/.exec(line);
        if (marker) {
          const [, id, handoff, issue] = marker;
          restore = { id, handoff };
          if (issue !== '-' && info.resolvedIssueUrl === issue) restore.pull = info.resolvedPullRequestUrl || info.livePullRequest?.shownUrl;
        } else if (restore && restore.handoff !== '-') {
          restore.workspace = extractPauseWorkingDirectory(line) || restore.workspace;
          restore.session = selectLastSessionId(line) || restore.session;
        }
      }
    },
    { overlapBytes: 0 }
  );
  if (!restore) return null;
  const script = '[ -z "$1" ] || rm -f -- "$1" || exit 126; [ -n "$1" ] || export HIVE_MIND_KILL_RECOVERY=1; export HIVE_MIND_FIX_RESTORE="$2"; shift 2; exec fix "$@"';
  const launch = { binary: 'sh', args: ['-c', script, 'resume-fix', automatic ? '' : TASK_PAUSE_MARKER, JSON.stringify(restore), ...info.args], retainedFix: true, display: 'Resume retained /fix --' + parsed.mode };
  return { args: [...info.args], launch, lastSessionId: restore.session || null };
}

// Never replay a task from the beginning on automatic recovery. Only the
// retained container can prove that the checkpoint matches this invocation.
export async function retainedTaskCommand(info, path, { automatic = false } = {}) {
  if (info.command !== 'task' || !path || !Array.isArray(info.args)) return null;
  const lines = await readLogMarkerLines(path, /\[HIVE-MIND TASK CHECKPOINT\]/);
  const marker = [...lines.matchAll(/^(?:\[[^\]\r\n]*\] )*\[HIVE-MIND TASK CHECKPOINT\] ([a-f0-9-]{36}) ([a-f0-9-]{36}) (ready|pending|complete)\r?$/gm)].at(-1);
  if (!marker) return null;
  if (marker[1] !== info.executionUuid || marker[3] !== 'ready' || (automatic && !info.observedContainerId)) return { blocked: true };
  const script = '[ -z "$1" ] || rm -f -- "$1" || exit 126; [ -n "$1" ] || export HIVE_MIND_KILL_RECOVERY=1; export HIVE_MIND_TASK_RESTORE="$2"; shift 2; exec task "$@"';
  const launch = { binary: 'sh', args: ['-c', script, 'resume-task', automatic ? '' : TASK_PAUSE_MARKER, marker[2], ...info.args], retainedTask: true, display: 'Resume retained /task' };
  return { args: [...info.args], launch };
}

export function buildPausedTaskCommand(info, lastSessionId, { automatic = false } = {}) {
  const command = info.command || 'solve';
  if (command === 'fix') {
    const solve = fixSolveHandoff(info);
    if (!solve || !lastSessionId || !info.pauseWorkingDirectory) return null;
    return { ...buildPausedTaskCommand(solve, lastSessionId, { automatic }), args: [...info.args] };
  }
  let args = Array.isArray(info.args) ? [...info.args] : [info.url].filter(Boolean);
  if (command === 'solve') {
    args = stripResumeFlag(args);
    if (info.pauseWorkingDirectory) {
      args = args.filter((arg, index) => arg !== '--working-directory' && args[index - 1] !== '--working-directory' && !arg.startsWith('--working-directory='));
      args.push('--working-directory', info.pauseWorkingDirectory);
    }
    if (lastSessionId) args.push('--resume', lastSessionId);
  }
  // A solve that reached its AI tool already had a clone. Refuse to start if
  // that clone is gone, since solve would otherwise create a fresh one.
  const workspace = command === 'solve' && (lastSessionId || automatic) ? info.pauseWorkingDirectory : '';
  const script = 'if [ -n "$2" ] && [ ! -e "$2/.git" ]; then printf "Original workspace is missing: %s\\n" "$2" >&2; exit 127; fi; [ -z "$1" ] || rm -f -- "$1" || exit 126; [ -n "$1" ] || export HIVE_MIND_KILL_RECOVERY=1; shift 2; exec "$@"';
  return { args, launch: { binary: 'sh', args: ['-c', script, 'resume-task', automatic ? '' : TASK_PAUSE_MARKER, workspace || '', command, ...args] } };
}

/** Reconcile the durable record with Docker, including externally frozen tasks. */
export function reconcileDockerPause(info, state, metadata = {}, now = () => new Date()) {
  if (isIndeterminateDockerState(state)) return false;
  if (state === 'paused') {
    if (isSessionPaused(info)) return false;
    info.paused = true;
    info.pausedAt = metadata.pausedAt || now().toISOString();
    info.pausedBy = metadata.pausedBy || null;
    info.pauseReason = metadata.pauseReason || null;
    info.pauseCount = Math.max((info.pauseCount || 0) + 1, metadata.pauseCount || 0);
    return true;
  }
  if (!isSessionPaused(info)) return false;
  if (state === 'running' && info.pausedBy === 'capacity' && !info.stopPending && !info.stopRequestedByUser) {
    const unpausedAt = now().toISOString();
    // Keep an existing attempt and its delivery receipts. A thaw alone
    // neither starts a new attempt nor authorizes a new PR comment.
    info.recoveryLifecycle ??= { kind: 'unpause', startedAt: unpausedAt };
    info.capacityUnpausedAt = unpausedAt;
    info.recoveryLifecycle.lastReportedMs = 0;
  }
  // A frozen task that exits cannot do more work. Preserve its files and
  // require an explicit resume rather than automatically launching a solve.
  if (['removed', 'exited', 'dead'].includes(state)) {
    info.pausedTaskExited = true;
    info.stopRequestedByUser = true;
  }
  for (const key of ['paused', 'pausedAt', 'pausedBy', 'pauseReason', 'pauseAlertedAt']) delete info[key];
  return true;
}

const fail = error => ({ success: false, error });
const isLive = state => state === 'running' || state === 'paused';

export function createSessionPauseControls({ afterStop, activeSessions, sessionsInFlight, controlsInFlight = new Set(), findSession, getRunner, persist, logEvent = () => {} }) {
  async function withDockerTask(identifier, options, operation, { allowDuringMonitor = false } = {}) {
    const entry = findSession(identifier);
    if (!entry) return fail('No tracked task found for this session.');
    if (entry.sessionInfo.isolationBackend !== 'docker' && !(allowDuringMonitor && entry.sessionInfo.isolationBackend)) return fail('This command requires Docker isolation. Screen and tmux tasks can be stopped with /stop.');
    const { sessionName } = entry;
    const monitorBusy = sessionsInFlight.has(sessionName) && (!allowDuringMonitor || entry.sessionInfo.explicitResumePending);
    if (controlsInFlight.has(sessionName) || monitorBusy) return fail('This task is being monitored or controlled. Try again shortly.');
    controlsInFlight.add(sessionName);
    try {
      const runner = options.runner || (await getRunner());
      return await operation(entry, runner);
    } catch (error) {
      return fail(error.message);
    } finally {
      controlsInFlight.delete(sessionName);
    }
  }

  async function inspect(entry, runner, verbose, { readOnly = false } = {}) {
    const info = entry.sessionInfo;
    const status = await runner.querySessionStatus(info.executionUuid || info.sessionId || entry.sessionName, verbose);
    const container = status.sessionName || info.containerName || info.dockerContainerName || info.sessionId || entry.sessionName;
    const identifier = status.uuid || info.executionUuid || container;
    const state = (await runner.inspectDockerContainerState(container, verbose)) || status.dockerState;
    const observed = { status, container, identifier, state };
    if (readOnly) return observed;
    await reconcileObservedState(entry, observed);
    return observed;
  }

  async function reconcileObservedState(entry, { status, container, state }, persistState = persist) {
    const info = entry.sessionInfo;
    if (status.logPath) info.logPath = status.logPath;
    if (status.uuid) info.executionUuid = status.uuid;
    const changed = reconcileDockerPause(info, state, status);
    if (changed || (status.sessionName && info.dockerContainerName !== container)) {
      info.dockerContainerName = container;
      await persistState(entry.sessionName, info);
    }
  }

  const unavailableState = state => fail(`Docker container state is ${state || 'unavailable'}. Check /status; /resume requires an exited container with its files intact.`);

  async function freeze(identifier, action, options = {}) {
    return withDockerTask(identifier, options, async (entry, runner) => {
      const { sessionName, sessionInfo: info } = entry;
      if (options.transition) {
        const result = await options.transition();
        reconcileDockerPause(info, action === 'pause' ? 'paused' : 'running', { pausedBy: options.requestedBy, pauseReason: options.reason });
        await persist(sessionName, info);
        logEvent(action === 'pause' ? 'session_paused' : 'session_unpaused', { sessionName, requestedBy: options.requestedBy, status: result.status });
        return result;
      }
      const current = await inspect(entry, runner, options.verbose);
      if (!isLive(current.state)) return unavailableState(current.state);
      const pause = action === 'pause';
      const run = pause ? runner.pauseDockerSession : runner.unpauseDockerSession;
      const dispatch = () => run(current.identifier, options);
      const result = pause ? await dispatch() : await (await import('../../pressure/state.mjs')).withCapacity({ recovery: true, execution: info.executionUuid, unpause: info.pausedBy === 'capacity' || 'manual' }, dispatch);
      if (!result.success) {
        // The CLI may have lost its reply after Docker already changed state.
        await inspect(entry, runner, options.verbose);
        return result;
      }
      const state = pause ? 'paused' : 'running';
      // A person can take over a policy freeze without another Docker
      // transition. Keep its original timestamp and count.
      if (pause && info.pausedBy === 'capacity') {
        info.pausedBy = options.requestedBy || 'manual';
        info.pauseReason = options.reason || null;
      }
      reconcileDockerPause(info, state, { ...result, pausedBy: options.requestedBy, pauseReason: options.reason });
      await persist(sessionName, info);
      logEvent(pause ? 'session_paused' : 'session_unpaused', { sessionName, requestedBy: options.requestedBy || null, status: result.status });
      return { success: true, sessionId: sessionName, alreadyPaused: result.status === 'already-paused', notPaused: result.status === 'not-paused' };
    });
  }

  async function stopTrackedDockerSession(identifier, options = {}) {
    return withDockerTask(
      identifier,
      options,
      async (entry, runner) => {
        const { sessionName, sessionInfo: info } = entry;
        const warnings = new Set();
        const save = async () => {
          if (activeSessions.get(sessionName) !== info) return;
          try {
            await boundedProbe('stop persistence', () => persist(sessionName, info), AbortSignal.timeout(2000), sessionName);
          } catch (error) {
            warnings.add('Persistence: ' + error.message);
          }
        };
        const deferred = () => ({
          success: true,
          pending: true,
          ...(warnings.size && { warning: sanitizeCredentialText([...warnings, 'The pending stop may be lost on restart. Check status and retry if needed.'].join(' ')) }),
        });
        const docker = info.isolationBackend === 'docker';
        const container = info.dockerContainerName || info.sessionId || sessionName;
        const direct = docker && runner.stopDockerExecution;
        const previous = info.stopPending;
        const escalate = options.force && !previous?.force;
        if (direct && info.stopDeliveredAt && !previous) return { success: true, delivered: true, backend: 'docker', stage: 'dispatch' };
        const intent = { resumeCount: info.stopResumeCount ?? options.resumeCount ?? 0, requestedBy: options.requestedBy || null, force: Boolean(options.force), timeoutSeconds: options.timeoutSeconds, executionUuid: options.executionUuid || info.executionUuid, container: options.container || container, containerId: options.containerId || info.observedContainerId, stopAttempts: options.stopAttempts || 0, ...(direct && options.dispatchedAt && { dispatchedAt: options.dispatchedAt }), ...(direct && options.startedAt && { startedAt: options.startedAt }) };
        if (direct && previous) {
          Object.assign(intent, previous);
          intent.executionUuid ||= info.executionUuid;
          if (escalate) {
            intent.force = true;
            intent.stopAttempts = 0;
            delete intent.dispatchedAt;
          }
        }
        if (intent.executionUuid && info.executionUuid !== intent.executionUuid) return fail('Stop requested for a different execution.');
        if (info.retainedForResume || info.completionNotifiedAt) return fail('The task has already finished.');
        const current = () => activeSessions.get(sessionName) === info && info.executionUuid === intent.executionUuid && !info.completionNotifiedAt && !info.retainedForResume;
        const observe = async () => {
          if (!intent.executionUuid || !current()) return;
          const status = await runner.querySessionStatus(intent.executionUuid, options.verbose);
          if (!status?.exists || status.uuid !== intent.executionUuid || status.sessionName !== intent.container || intent.container !== container) return;
          const id = status.processIds?.containerId;
          if (intent.containerId && id !== intent.containerId) return;
          const state = await runner.inspectDockerContainerState(id || container, options.verbose);
          if (current()) return state;
        };
        const interrupted = warning => ({ success: true, pending: true, interrupted: true, warning: sanitizeCredentialText([deferred().warning, warning].filter(Boolean).join(' ')) });
        const observedExit = async () => {
          delete info.stopPending;
          await save();
          return { success: true, exited: true, warning: 'Stop helper interrupted. The task has exited. The cause is unconfirmed.' };
        };
        if (!direct && intent.stopAttempts) {
          // The monitor (including after a restart) must never resend a stop
          // by a reused session name or against an unconfirmed execution.
          if (intent.stopAttempts >= 2 || !docker) return interrupted('Stop helper interrupted. Automatic retry unavailable. Verify /status before another request.');
          const state = await observe().catch(() => null);
          if (['exited', 'dead'].includes(state)) return observedExit();
          if (!isLive(state) || options.signal?.aborted) return interrupted('Stop deferred until the original running execution can be verified.');
        }
        info.stopPending = intent;
        delete info.stopRequestedByUser;
        delete info.stopRequestedBy;
        delete info.stopDeliveredAt;
        await save();
        const identity = { sessionName, executionUuid: info.executionUuid || null, url: sanitizeCredentialText(info.url || ''), launchPending: Boolean(info.launchPending) };
        logEvent('session_stop_requested', { ...identity, requestedBy: intent.requestedBy });
        if (info.recoveryWait) {
          info.stopRequestedByUser = true;
          info.stopRequestedBy = intent.requestedBy;
          info.stopDeliveredAt = new Date().toISOString();
          delete info.stopPending;
          delete info.recoveryWait;
          await save();
          logEvent('session_recovery_cancelled', identity);
          return { success: true };
        }
        if (info.launchPending && !info.executionUuid && !options.deliver) return deferred();
        if (direct) {
          if (!warnings.size) options.progress?.('requested');
          const progress = (stage, signal) => {
            if (stage === 'dispatched') logEvent('session_stop_dispatched', { ...identity, containerId: intent.containerId, startedAt: intent.startedAt, signal });
            options.progress?.(stage, signal);
          };
          const result = await direct(intent, { current, save: () => persist(sessionName, info), signal: options.signal, progress });
          if (!current()) return fail('Tracked execution changed during stop. Check /status.');
          if (result.exited) {
            if (result.delivered) {
              info.stopDeliveredAt = intent.dispatchedAt;
              info.stopRequestedByUser = true;
              info.stopRequestedBy = intent.requestedBy;
            }
            reconcileDockerPause(info, result.state);
            if (result.delivered || !intent.stopAttempts) delete info.stopPending;
            else intent.exitObserved = true;
          }
          const start = globalThis.performance.now();
          await save();
          result.timings.cleanup = Math.ceil(globalThis.performance.now() - start);
          if (warnings.size) result.warning = [result.warning, ...warnings].filter(Boolean).join(' ');
          logEvent(result.exited ? 'session_stop_observed' : 'session_stop_pending', { ...identity, ...result });
          if (result.exited && afterStop) setTimeout(() => Promise.resolve(afterStop(sessionName)).catch(error => console.warn('Post-stop check failed:', sanitizeCredentialText(error.message))), 100).unref();
          return result;
        }
        // Persist the attempt before invoking the helper. A lost response or
        // a bot restart must not reset the automatic retry budget.
        if (intent.executionUuid && !info.launchPending) {
          intent.stopAttempts++;
          await save();
          if (!current()) return fail('The tracked execution changed before stop.');
        }
        let marked = false;
        if (docker && ['solve', 'fix'].includes(info.command) && !intent.force) {
          try {
            await runner.markDockerTaskForStop(container);
            marked = true;
          } catch (error) {
            warnings.add(`Could not confirm workspace retention: ${error.message}`);
          }
        }
        let result;
        try {
          if (intent.executionUuid && !current()) return fail('The tracked execution changed before stop.');
          result = await runner.stopIsolatedSession(intent.executionUuid || container, options.verbose, { force: intent.force, timeoutSeconds: intent.timeoutSeconds, signal: options.signal, backend: info.isolationBackend });
        } catch (error) {
          result = { ...fail(error.message), interrupted: Boolean(error.signal || options.signal?.aborted) };
        }
        if (!result.success && (result.interrupted || /SIG(?:TERM|KILL|INT)\b|timed? out/i.test(result.error))) {
          intent.stopAttempts ||= 1;
          const state = docker ? await observe().catch(() => null) : null;
          if (!current()) return fail('Stop helper interrupted and the tracked execution changed. Verify /status.');
          logEvent('session_stop_interrupted', { ...identity, state, attempt: intent.stopAttempts });
          if (['exited', 'dead'].includes(state)) return observedExit();
          await save();
          return interrupted(intent.stopAttempts === 1 && docker ? 'Stop helper interrupted. Retry requires the same live execution.' : 'Stop helper interrupted. Check /status before another request.');
        }
        if (!result.success && info.launchPending && /No execution found|no such container|not running/i.test(result.error)) return deferred();
        delete info.stopPending;
        if (result.success) {
          info.stopDeliveredAt = new Date().toISOString();
          info.stopRequestedByUser = true;
          info.stopRequestedBy = intent.requestedBy;
          logEvent('session_stop_delivered', identity);
        } else {
          result.error = sanitizeCredentialText(result.error || 'Stop failed');
          logEvent('session_stop_failed', { ...identity, error: result.error });
        }
        await save();
        if (!result.success && marked) {
          try {
            await runner.cancelDockerTaskStop?.(container);
          } catch (error) {
            warnings.add(error.message);
          }
        }
        if (docker)
          try {
            const after = await inspect(entry, runner, options.verbose, { readOnly: true });
            if (intent.executionUuid && after.status.uuid && after.status.uuid !== intent.executionUuid) throw new Error('Execution changed during stop');
            if (result.success && ['exited', 'dead'].includes(after.state)) result = { ...result, exited: true };
            if (result.success || isLive(after.state)) await reconcileObservedState(entry, after, save);
          } catch (error) {
            warnings.add(`Could not verify Docker state after stop: ${error.message}`);
          }
        if (result.success && afterStop) {
          let remaining = 30;
          const check = async () => {
            if (options.signal?.aborted || activeSessions.get(sessionName) !== info || info.completionNotifiedAt || info.retainedForResume) return;
            try {
              await afterStop(sessionName);
            } catch (error) {
              console.warn('Post-stop check failed:', sanitizeCredentialText(error.message));
            }
            if (--remaining > 0 && !info.completionNotifiedAt) setTimeout(check, 500).unref();
          };
          setTimeout(check, 100).unref();
        }
        return warnings.size ? { ...result, warning: sanitizeCredentialText([...warnings].join('\n')) } : result;
      },
      { allowDuringMonitor: true }
    );
  }

  async function adopt(entry, result, args) {
    const { sessionName, sessionInfo: info } = entry;
    const next = result.containerName || result.sessionId || sessionName;
    const updated = { ...info, args, sessionId: next, executionUuid: result.executionUuid || info.executionUuid, startTime: new Date(), rootSessionName: info.rootSessionName || sessionName, rootStartTime: info.rootStartTime || info.startTime };
    for (const key of [...COMPLETION_STATE_FIELDS, 'terminalObservation', 'completionRecordedFor', 'observedContainerId', 'adoptedDocker', 'retainedForResume', 'stopOutcome', 'explicitResumePending', 'stopPending', 'stopDeliveredAt', 'pausedTaskExited', 'stopRequestedByUser', 'stopRequestedBy', 'lastKnownStatus', 'lastKnownExitCode', 'oomEventObservedAt', 'containerResourceLimitExceeded', 'dockerBackendGoneFirstSeenAt', 'containerFilesystemLastBytes', 'containerFilesystemLastObservedAt', 'pauseCardState', 'capacityUnpausedAt', 'pauseState', 'pauseRequestedBy', 'killRecoverySessionId', 'killRecoveryContainerName', 'recoveryWait', 'recoveryLifecycle', 'worker', 'launchGate', 'launchPending', 'launchedAt', 'containerSeenAt', 'statusQueryErrorCount']) delete updated[key];
    updated.stopResumeCount = Math.max(info.stopResumeCount || 0, info.explicitResumePending?.resumeCount || 0) + 1;
    updated.dockerContainerName = next;
    updated.containerName = next;
    updated.containerFilesystemInheritedBytes = result.containerFilesystemInheritedBytes ?? info.containerFilesystemInheritedBytes;
    updated.explicitResumeLogStartBytes = info.explicitResumePending?.logStartBytes ?? null;
    if (result.manager) {
      updated.startTime = new Date(result.manager.started);
      updated.observedContainerId = result.manager.containerId;
      updated.recoveryLifecycle = { kind: 'container', manager: true, attempt: updated.stopResumeCount, startedAt: result.manager.started, lastReportedMs: 0 };
    }
    await persist(next, updated, sessionName);
    activeSessions.delete(sessionName);
    activeSessions.set(next, updated);
    logEvent('session_explicitly_resumed', { sessionName, sessionId: next });
    return { success: true, sessionId: next };
  }

  async function reconcileInterruptedResume(entry, runner, verbose) {
    const { sessionName, sessionInfo: info } = entry;
    const current = await inspect(entry, runner, verbose);
    const replaced = current.container !== info.sessionId && current.container !== sessionName;
    if (isLive(current.state) || (replaced && isStoppedDockerState(current.state)) || (current.status.resumeCount || 0) > info.explicitResumePending.resumeCount) {
      return adopt(
        entry,
        {
          sessionId: current.container,
          executionUuid: current.identifier,
          containerFilesystemInheritedBytes: replaced ? getCarriedContainerDiskUsage(info) : info.containerFilesystemInheritedBytes,
        },
        info.args
      );
    }
    if (!isIndeterminateDockerState(current.state)) {
      delete info.explicitResumePending;
      await persist(sessionName, info);
    }
    return null;
  }

  async function getDockerTaskControlState(identifier, options = {}) {
    const entry = findSession(identifier);
    if (entry?.sessionInfo.isolationBackend !== 'docker') return fail('No tracked Docker task found for this session.');
    try {
      const { state } = await inspect(entry, options.runner || (await getRunner()), options.verbose, { readOnly: true });
      return state ? { success: true, state } : unavailableState(state);
    } catch (error) {
      return fail(error.message);
    }
  }

  async function resumeStoppedSession(identifier, options = {}) {
    return withDockerTask(identifier, options, async (entry, runner) => {
      const { sessionName, sessionInfo: info } = entry;
      if (info.explicitResumePending) {
        const adopted = await reconcileInterruptedResume(entry, runner, options.verbose);
        if (adopted) return adopted;
        if (info.explicitResumePending) return fail('The previous resume is unresolved. Check /status and try again.');
      }
      const current = await inspect(entry, runner, options.verbose);
      if (current.state === 'paused') return fail('Task is paused. Use /unpause to continue the same process, or /stop then /resume to restart with its files.');
      if (current.state === 'running') return fail('Task is already running.');
      if (!isStoppedDockerState(current.state)) return unavailableState(current.state);
      if (isFormalAiTask({ args: info.args || [], model: info.model }) || hasUseRouterFlag(info.args || [])) return fail('Retained-filesystem resume is unavailable for tasks using the router or a Formal AI sidecar.');
      const markers = await readLogMarkerLines(info.logPath, /Creating temporary directory(?: for resumed session)?:|Working directory:|Repository dir:/);
      info.pauseWorkingDirectory ||= extractPauseWorkingDirectory(markers);
      const lastSessionId = await readLastSessionIdFromLog(info.logPath, { verbose: options.verbose });
      if (info.command === 'solve' && (lastSessionId || info.args?.includes('--auto-cleanup')) && !info.pauseWorkingDirectory) return fail('The original working directory could not be found. The container is retained.');
      const command = (await retainedTaskCommand(info, info.logPath)) ?? (await retainedFixCommand(info, info.logPath)) ?? buildPausedTaskCommand(info, lastSessionId);
      if (command?.blocked) return fail('Verify the execution and pending or completed task before resuming. The container is retained.');
      if (!command) return fail('Cannot verify the solve handoff, tool session and original working directory. The container is retained.');
      const size = await runner.getDockerContainerWritableLayerSize?.(current.container, options.verbose);
      if (Number.isFinite(size)) info.containerFilesystemLastBytes = size;
      const previousArgs = info.args;
      info.args = command.args;
      const logStartBytes = info.logPath
        ? await stat(info.logPath)
            .then(file => file.size)
            .catch(() => null)
        : null;
      info.explicitResumePending = { resumeCount: current.status.resumeCount || 0, logStartBytes };
      try {
        await persist(sessionName, info);
      } catch (error) {
        info.args = previousArgs;
        delete info.explicitResumePending;
        throw error;
      }
      const resumed = await resumeKilledSessionInPlace({ sessionName, sessionInfo: { ...info, sessionId: current.container }, plan: { command: command.launch }, runner, requireRetained: true, verbose: options.verbose });
      if (!resumed.resumed) {
        if (resumed.reason === IN_PLACE_SKIP_REASONS.STARTUP_FAILED) {
          delete info.explicitResumePending;
          info.args = previousArgs;
          await persist(sessionName, info);
          return fail(resumed.error);
        }
        const adopted = await reconcileInterruptedResume(entry, runner, options.verbose);
        return adopted || fail(`Cannot resume the retained container (${resumed.error || resumed.reason}).`);
      }
      return adopt(entry, resumed, command.args);
    });
  }

  return {
    pauseTrackedSession: (id, options) => freeze(id, 'pause', options),
    unpauseTrackedSession: (id, options) => freeze(id, 'unpause', options),
    resumeStoppedSession,
    getDockerTaskControlState,
    stopTrackedDockerSession,
    async adoptManagerResume(entry, receipt, runner, verbose) {
      const { sessionName, sessionInfo: info } = entry;
      const status = await runner.querySessionStatus(info.executionUuid, verbose);
      if (activeSessions.get(sessionName) !== info || controlsInFlight.has(sessionName) || info.stopPending || info.stopRequestedByUser || info.stopDeliveredAt || info.paused || info.pausedBy || info.retainedForResume !== true || status.uuid !== receipt.execution || status.processIds?.containerId !== receipt.containerId || status.sessionName !== receipt.name || !(status.resumeCount > (info.stopResumeCount || 0))) return null;
      return adopt(entry, { manager: receipt, sessionId: receipt.name, executionUuid: receipt.execution }, info.args);
    },
    reconcileInterruptedResume,
  };
}
