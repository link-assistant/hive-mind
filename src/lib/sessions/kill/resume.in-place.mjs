/**
 * Re-enter the *same* container when recovering a killed session (issue #2189).
 *
 * The incident behind #2189 ended with a session that was killed 10 minutes
 * after the AI tool had already finished its work. Recovery, when it finally
 * happened, threw that container away: a fresh isolated run re-cloned the
 * repository, re-installed everything and re-did work that was sitting on disk.
 * The issue asks for the opposite — "ideally re-entering the same `$` session
 * id / container".
 *
 * `start-command@0.33.0` (upstream link-foundation/start#162, filed from this
 * very issue) makes that possible: `$ --resume <id> -- <command>` commits the
 * stopped container's filesystem and runs the recovery command in a container
 * derived from that snapshot, keeping the original execution UUID and log.
 *
 * Not every session may take that path, and the exceptions are deliberate:
 *
 * - **Formal AI tasks** (issue #2146) reach their sidecar over an *internal*
 *   Docker network that Hive Mind attaches with `docker network connect` after
 *   the container is created. `$` knows nothing about that network, so a
 *   resumed container would come up without it and the task would silently talk
 *   to nothing. #2146 requires Formal AI to fail closed, so these fall back to
 *   the normal launch path, which re-acquires the sidecar lease properly.
 * - **`--use-router` tasks** are attached to the router network the same way,
 *   with a freshly minted token, and have the same problem.
 * - **Resource-limited tasks on `$` < 0.35.0** received CPU/RAM controls
 *   through `docker update`, after the original container was created. Docker
 *   snapshots do not retain those HostConfig controls, so these use the gated
 *   fresh-launch path that reapplies every configured limit before the
 *   recovery command starts. From 0.35.0 (link-foundation/start#176, filed
 *   from issue #2408) `$ --resume` reads the stopped container's HostConfig and
 *   re-applies its limits to the snapshot-derived one, so these resume in place
 *   too — keeping one execution UUID and one log. Hive Mind re-asserts CPU/RAM
 *   right after the resume anyway, and carries the writable-layer usage so far
 *   into the new container's disk allowance (a snapshot starts with an empty
 *   writable layer, which would otherwise reset the quota).
 *
 * Everything else — the overwhelming majority, and every session in the
 * original incident — resumes in place.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2189
 * @see https://github.com/link-foundation/start/issues/162
 * @see https://github.com/link-foundation/start/issues/176
 * @see https://github.com/link-assistant/hive-mind/issues/2146
 * @see https://github.com/link-assistant/hive-mind/issues/2408
 */

import semver from 'semver';
import { isFormalAiTask } from '../../formal-ai/sidecar.mjs';
import { hasUseRouterFlag } from '../../router/isolation.mjs';
import { RESUME_MODES } from '../../docker/isolation/resume.mjs';
import { buildShellCommand } from '../../runtime/shell-command.mjs';
import { runGuardedSnapshotResume } from '../kill-recovery-snapshot-guard.mjs';
import { canPruneStoppedContainer } from '../kill-recovery-snapshot-cleanup.mjs';

/** Why a killed session cannot be re-entered in place. Reported, never thrown. */
export const IN_PLACE_SKIP_REASONS = Object.freeze({
  NOT_DOCKER: 'not-docker',
  NO_IDENTIFIER: 'no-identifier',
  FORMAL_AI_TASK: 'formal-ai-task',
  ROUTER_TASK: 'router-task',
  RESOURCE_LIMITS: 'container-resource-limits',
  DISK_USAGE_UNKNOWN: 'container-disk-usage-unknown',
  NO_RESUME_SUPPORT: 'no-resume-support',
  CONTAINER_GONE: 'container-gone',
  UNSUPPORTED: 'resume-unsupported',
  REFUSED: 'resume-refused',
  STARTUP_FAILED: 'resume-startup-failed',
  INSUFFICIENT_DISK: 'insufficient-disk',
  ERROR: 'resume-error',
});

/** First start-command release whose `$ --resume` keeps HostConfig limits (start#176). */
export const MIN_START_COMMAND_RESUME_KEEPS_LIMITS_VERSION = '0.35.0';

/**
 * Whether the installed `$` re-applies a container's resource limits when it
 * resumes it from a snapshot. An unknown version is treated as "no".
 *
 * @param {string|null} version - Output of getStartCommandVersion()
 * @returns {boolean}
 */
export function startCommandResumeKeepsResourceLimits(version) {
  const parsed = semver.valid(semver.coerce(version || ''));
  return Boolean(parsed && semver.gte(parsed, MIN_START_COMMAND_RESUME_KEEPS_LIMITS_VERSION));
}

/** True when the session was launched with any Hive Mind container limit. */
export function hasSessionContainerResourceLimits(sessionInfo) {
  const limits = sessionInfo?.containerResourceLimits;
  return Boolean(limits && (Number.isFinite(limits.cpuCores) || Number.isFinite(limits.memoryBytes) || Number.isFinite(limits.diskBytes) || Object.values(limits.requested || {}).some(Boolean)));
}

/**
 * Writable-layer bytes the session's execution has used across every
 * container it has run in so far: what earlier snapshots carried in, plus what
 * the current container has written (last monitor measurement). Null when the
 * current container was never measured.
 *
 * @param {Object} sessionInfo
 * @returns {number|null}
 */
export function getCarriedContainerDiskUsage(sessionInfo) {
  const last = sessionInfo?.containerFilesystemLastBytes;
  if (!Number.isFinite(last)) return null;
  const inherited = Number.isFinite(sessionInfo?.containerFilesystemInheritedBytes) ? sessionInfo.containerFilesystemInheritedBytes : 0;
  return inherited + last;
}

/**
 * Decide — purely, from persisted facts — whether a killed session is a
 * candidate for a same-container resume.
 *
 * Kept separate from the Docker probe below so the policy is testable without a
 * daemon, and so a caller can report precisely *why* a session was relaunched
 * from scratch instead of resumed.
 *
 * @param {Object} options
 * @param {string} options.sessionName - The killed session's name (= container name)
 * @param {Object} options.sessionInfo - Persisted session info
 * @param {boolean} [options.resumeKeepsResourceLimits] - The installed `$` re-applies
 *   HostConfig limits on resume (start-command >= 0.35.0)
 * @returns {{eligible: boolean, reason: string, identifier: string|null, containerName: string|null}}
 */
export function planSameContainerResume({ sessionName = null, sessionInfo = {}, resumeKeepsResourceLimits = false } = {}) {
  const containerName = sessionInfo?.containerName || sessionInfo?.dockerContainerName || sessionInfo?.sessionId || sessionName || null;
  const identifier = sessionInfo?.executionUuid || containerName || null;
  const base = { eligible: false, identifier, containerName };

  if (sessionInfo?.isolationBackend !== 'docker') {
    // screen/tmux sessions have no filesystem to preserve: their work happens
    // on the host, which a fresh run already sees.
    return { ...base, reason: IN_PLACE_SKIP_REASONS.NOT_DOCKER };
  }
  if (!identifier) return { ...base, reason: IN_PLACE_SKIP_REASONS.NO_IDENTIFIER };

  const args = Array.isArray(sessionInfo?.args) ? sessionInfo.args : [];
  if (isFormalAiTask({ args, model: sessionInfo?.model || null })) {
    return { ...base, reason: IN_PLACE_SKIP_REASONS.FORMAL_AI_TASK };
  }
  if (hasUseRouterFlag(args)) return { ...base, reason: IN_PLACE_SKIP_REASONS.ROUTER_TASK };

  // A replacement command is resumed by committing the stopped container and
  // starting a new snapshot-derived one. Docker does not copy HostConfig
  // settings changed through `docker update`, so before start-command 0.35.0
  // Hive Mind's CPU/RAM controls would disappear. Those versions use the normal
  // launch path, whose start gate reapplies every configured limit before the
  // recovery command is allowed to run.
  if (hasSessionContainerResourceLimits(sessionInfo)) {
    if (!resumeKeepsResourceLimits) return { ...base, reason: IN_PLACE_SKIP_REASONS.RESOURCE_LIMITS };
    // The disk limit is enforced by the monitor against the writable layer,
    // which a snapshot resets. Without a measurement of what was used so far
    // the allowance would silently start over, so take the fresh path instead.
    if (Number.isFinite(sessionInfo?.containerResourceLimits?.diskBytes) && getCarriedContainerDiskUsage(sessionInfo) === null) {
      return { ...base, reason: IN_PLACE_SKIP_REASONS.DISK_USAGE_UNKNOWN };
    }
  }

  return { ...base, eligible: true, reason: 'ready' };
}

/**
 * Attempt the same-container resume. Never throws, and never leaves work
 * running that it does not report: the caller may only fall back to a fresh
 * launch when `resumed` is false.
 *
 * @param {Object} options
 * @param {string} options.sessionName - The killed session's name
 * @param {Object} options.sessionInfo - Persisted session info
 * @param {Object} options.plan - Result of planKillRecovery() (needs `command.binary` and `command.args`)
 * @param {Object} options.runner - Isolation runner module
 * @param {Function} [options.notify] - Recovery lifecycle reporter (`{phase, attempt, reason}`)
 * @param {Object} [options.snapshotGuard] - Test seams for the #2889 guard (`queue`, `sleep`, `now`, `waitMs`, `pollMs`)
 * @param {boolean} [options.verbose]
 * @returns {Promise<{resumed: boolean, reason: string, sessionId: string|null, executionUuid: string|null, mode: string|null, snapshotImage: string|null, containerName?: string|null, originalRemoved?: boolean, containerFilesystemInheritedBytes: number|null, resourceLimitReapplyError: string|null}>}
 */
export async function resumeKilledSessionInPlace({ sessionName, sessionInfo, plan, runner, notify = async () => {}, snapshotGuard = {}, signal, requireRetained = false, verbose = false } = {}) {
  const limited = hasSessionContainerResourceLimits(sessionInfo);
  let startCommandVersion = null;
  if (limited && typeof runner?.getStartCommandVersion === 'function') {
    try {
      startCommandVersion = await runner.getStartCommandVersion({ verbose });
    } catch {
      startCommandVersion = null;
    }
  }
  const resumeKeepsResourceLimits = limited && startCommandResumeKeepsResourceLimits(startCommandVersion);
  const decision = planSameContainerResume({ sessionName, sessionInfo, resumeKeepsResourceLimits });
  const miss = reason => ({ resumed: false, reason, sessionId: null, executionUuid: decision.identifier, mode: null, snapshotImage: null, containerFilesystemInheritedBytes: null, resourceLimitReapplyError: null });
  if (verbose && limited) {
    console.log(`[VERBOSE] In-place resume of ${sessionName}: resource-limited session, $ version ${startCommandVersion || '(unknown)'} → ${decision.eligible ? 'eligible' : `skipped (${decision.reason})`}`);
  }
  const cancelled = () => signal?.aborted || !!sessionInfo?.stopPending || (!requireRetained && !!sessionInfo?.stopRequestedByUser);
  if (cancelled()) return miss('stopped-by-user');
  if (!decision.eligible) return miss(decision.reason);
  if (typeof runner?.resumeIsolatedSession !== 'function' || typeof runner?.checkDockerContainerExists !== 'function') {
    return miss(IN_PLACE_SKIP_REASONS.NO_RESUME_SUPPORT);
  }

  // A container that no longer exists has nothing left to re-enter; `$` would
  // fall back to a full relaunch, which is what the caller does anyway — but
  // through the path that also re-acquires leases.
  const exists = await runner.checkDockerContainerExists(decision.containerName, verbose);
  if (exists == null) return { ...miss('container-unverified'), error: 'Could not verify the previous container. Check Docker before retrying.' };
  if (!exists) return miss(IN_PLACE_SKIP_REASONS.CONTAINER_GONE);

  // Match the launch path's exec form and quote each argv element. A display
  // string may contain Telegram syntax or shell substitutions (#2630).
  let replacement = plan?.command;
  const retainedWrapper = replacement?.retainedFix || replacement?.retainedTask;
  const preserve = Boolean(sessionInfo.retainedHead || sessionInfo.worker?.ahead > 0);
  if (preserve && !retainedWrapper && !requireRetained && (!replacement || !sessionInfo.logPath || (replacement?.binary || sessionInfo.command || 'solve') !== 'solve')) return miss('workspace-unverified');
  if (replacement && sessionInfo?.logPath && (replacement?.binary || sessionInfo.command || 'solve') === 'solve' && !requireRetained) {
    const { extractPauseWorkingDirectory, buildPausedTaskCommand } = await import('../pause.mjs');
    const { readLogMarkerLines } = await import('../../logging/bounded-read.mjs');
    const markers = await readLogMarkerLines(sessionInfo.logPath, /Creating temporary directory|Working directory:|Repository dir:/);
    const workspace = extractPauseWorkingDirectory(markers);
    if (!workspace && (preserve || plan.lastSessionId)) return { ...miss('workspace-unverified'), error: 'Could not verify the retained workspace. Preserve the old container.' };
    if (workspace) {
      replacement = buildPausedTaskCommand({ command: 'solve', args: replacement.args, pauseWorkingDirectory: workspace }, plan.lastSessionId, { automatic: true }).launch;
      if (verbose) console.log(`[VERBOSE] Reusing retained workspace ${workspace}`);
    }
  }
  let command = replacement ? `exec ${buildShellCommand(replacement.binary || sessionInfo?.command || 'solve', replacement.args)}` : null;
  // Recalculate percentage policies even on a retained container. Docker
  // keeps a fixed cap across stop/start, but the replacement still has to
  // verify the cap from its own cgroup before executing any task code.
  if (command && sessionInfo.containerResourceLimits?.requested?.memory?.endsWith('%')) {
    if (!runner.applyDockerContainerResourceLimits) return { ...miss('limits-unverified'), error: 'Cannot reapply the recovery memory policy.' };
    const applied = await runner.applyDockerContainerResourceLimits(decision.containerName, sessionInfo.containerResourceLimits.requested, { stopped: true, memoryParents: sessionInfo.containerResourceLimits.memoryParents });
    if (!applied?.success || !applied.resolved?.memoryBytes) return { ...miss('limits-unverified'), error: 'Cannot apply the recovery memory policy.' };
    sessionInfo.containerResourceLimits = applied.resolved;
  }
  if (command && sessionInfo.containerResourceLimits?.memoryBytes) {
    const { memoryBytes, capacityBytes, requested } = sessionInfo.containerResourceLimits;
    const { guardedResume } = await import('../../docker/task-memory.mjs');
    command = guardedResume(command, memoryBytes, capacityBytes, Boolean(requested?.memoryPolicy));
  }
  const { withCapacity } = await import('../../../pressure/state.mjs');
  const resume = () =>
    withCapacity({ recovery: true, execution: sessionInfo.executionUuid }, () => {
      // A stop may arrive while waiting for the snapshot guard. An explicit
      // operator resume intentionally re-enters a stopped retained container.
      if (cancelled()) return { success: false, cancelled: true };
      let dispatched = false;
      const dispatch = async () => {
        if (sessionInfo.privateCodex) {
          const { privateAttempt } = await import('../../../codex-state/private.mjs');
          const { codexStatePaths } = await import('../../../codex-state/shared.mjs');
          const { homedir } = await import('node:os');
          if (!sessionInfo.requesterUserId || !(await privateAttempt(codexStatePaths(homedir()).sqlite, decision.containerName.replace(/(?:-resume-\d+)+$/u, ''), sessionInfo.requesterUserId))) return { success: false, withheld: true, uncertain: true };
        }
        if (cancelled()) return { success: false, cancelled: true };
        await (await import('../../queue/dispatch.mjs')).checkDispatch(undefined, true);
        if (cancelled()) return { success: false, cancelled: true };
        dispatched = true;
        return runner.resumeIsolatedSession(decision.identifier, { command, verbose, executionUuid: sessionInfo.executionUuid, containerName: decision.containerName, ...(requireRetained || preserve || retainedWrapper || (runner.resumeGeneration && !sessionInfo.observedContainerId) ? { requireRetained: true } : {}) });
      };
      if (!runner.resumeGeneration) return dispatch();
      return runner.resumeGeneration({ execution: sessionInfo.executionUuid, ...(sessionInfo.privateCodex && { owner: sessionInfo.requesterUserId }), name: decision.containerName, containerId: sessionInfo.observedContainerId, explicit: requireRetained ? sessionInfo.explicitResumePending : undefined }, dispatch).catch(error => {
        if (error.capacity) throw error;
        // Another controller may already own the generation. Keep the no-replay
        // result even when this request never reached the launcher.
        if (verbose) console.log('[VERBOSE] Retained resume failed ' + (dispatched ? 'after dispatch' : 'before dispatch during generation verification'));
        return { success: false, uncertain: true, withheld: !dispatched };
      });
    }).catch(error => {
      if (error.capacity) return { success: false, capacity: true, error: error.message };
      throw error;
    });
  // Issue #2889: a replacement command makes `$ --resume` commit the whole
  // writable layer. Several commits after one host-wide kill filled the disk,
  // so snapshots run one at a time and only with enough free disk. Containers
  // launched by start-command >= 0.37.0 carry a command handoff instead, and
  // `$` restarts them with `docker start`: nothing is copied, nothing waits.
  const launch =
    command && typeof runner?.inspectDockerTaskLaunch === 'function'
      ? await Promise.resolve()
          .then(() => runner.inspectDockerTaskLaunch(decision.containerName, { verbose }))
          .catch(() => null)
      : null;
  let guarded;
  if (!command || launch?.commandHandoff) {
    if (command)
      await Promise.resolve()
        .then(() => notify({ phase: 'launching', attempt: plan?.attempt ?? null, reason: `Requesting resume of ${decision.containerName}. Waiting for launch confirmation.` }))
        .catch(() => {});
    guarded = { skipped: false, result: await resume() };
  } else {
    // Legacy containers behind a fail-closed start gate shed their build
    // caches first, so the commit copies less.
    const prune = !requireRetained && !retainedWrapper && canPruneStoppedContainer(launch) && typeof runner?.pruneStoppedContainerCaches === 'function' ? () => runner.pruneStoppedContainerCaches(decision.containerName, { launch, verbose, originalId: sessionInfo.observedContainerId, executionUuid: sessionInfo.executionUuid, cancelled }) : null;
    guarded = await runGuardedSnapshotResume({ sessionName, sessionInfo, containerName: decision.containerName, runner, notify, attempt: plan?.attempt ?? null, prune, verbose, ...snapshotGuard, cancelled }, resume);
  }
  if (guarded.cancelled || guarded.result?.cancelled) return miss('stopped-by-user');
  if (guarded.uncertain) return { ...miss('container-unverified'), error: guarded.detail };
  if (guarded.skipped) return { ...miss(IN_PLACE_SKIP_REASONS.INSUFFICIENT_DISK), error: guarded.detail, unverifiedDisk: !guarded.evaluation.known };
  const result = guarded.result;
  if (result?.capacity) return { ...miss('capacity'), error: result.error };
  if (result?.uncertain) return { ...miss('resume-unconfirmed'), error: result.withheld ? 'Resume blocked before dispatch. Verify the saved intent, Docker identity and any earlier attempt before retrying.' : 'The previous resume may have started. Check the execution before retrying.' };
  if (!result?.success) {
    const reason = result?.unsupported ? IN_PLACE_SKIP_REASONS.UNSUPPORTED : IN_PLACE_SKIP_REASONS.REFUSED;
    if (verbose) console.log(`[VERBOSE] In-place resume of ${sessionName} was not possible (${reason}): ${result?.error || 'no reason given'}`);
    return { ...miss(reason), error: result?.error };
  }

  // `docker-snapshot` names the new container `<session>-resume-<attempt>`; the
  // old name stays addressable through upstream's `sessionNameHistory`, but the
  // *new* one is what `$ --status` reports on now, so that is what the monitor
  // has to track. A resume that somehow reports the old name (a `docker-start`
  // race, say) is tracked under the execution UUID instead, which upstream
  // resolves just as well and cannot collide with the dying session's entry.
  const returnedName = result.sessionName && result.sessionName !== sessionName ? result.sessionName : null;
  const sessionId = returnedName || (decision.identifier === sessionName ? decision.containerName : decision.identifier);

  // start#176 re-applies the old HostConfig limits, but only when its own
  // `docker inspect` succeeded (and a `relaunch` — the container vanished
  // after the existence check — has no HostConfig to copy at all). Re-assert
  // CPU/RAM so a silent miss upstream can never leave the recovery running
  // unbounded. A `docker-start` resume restarts the same container, whose
  // HostConfig (with the `docker update` limits) Docker keeps.
  let resourceLimitReapplyError = null;
  const cleanupOptions = { originalName: decision.containerName, originalId: sessionInfo.observedContainerId, executionUuid: sessionInfo.executionUuid, verbose };
  const resumedContainer = result.sessionName || decision.containerName;
  if (limited && result.mode !== RESUME_MODES.DOCKER_START && resumedContainer && typeof runner?.applyDockerContainerResourceLimits === 'function') {
    const requested = sessionInfo?.containerResourceLimits?.requested || {};
    const reapplied = await runner.applyDockerContainerResourceLimits(resumedContainer, requested);
    resourceLimitReapplyError = reapplied?.success ? null : reapplied?.error || 'unknown error';
    if (resourceLimitReapplyError) console.warn(`[session-kill-resume] Could not re-assert CPU/RAM limits on resumed container ${resumedContainer}: ${resourceLimitReapplyError}`);
    else {
      if (reapplied.resolved) sessionInfo.containerResourceLimits = reapplied.resolved;
      if (verbose) console.log(`[VERBOSE] In-place resume of ${sessionName}: CPU/RAM limits re-asserted on ${resumedContainer}`);
    }
  }
  // A successful `$ --resume` means launch accepted; the shell can still die
  // immediately. Inspect the replacement, never the killed original's state.
  if (resumedContainer && typeof runner?.checkResumedDockerStartup === 'function') {
    const expectedId = result.mode === RESUME_MODES.DOCKER_START ? sessionInfo.observedContainerId : undefined;
    const startup = await runner.checkResumedDockerStartup(resumedContainer, { verbose, expectedId, executionUuid: sessionInfo.executionUuid || result.uuid });
    if (startup?.uncertain) console.warn(`[session-kill-resume] Could not confirm startup of ${resumedContainer}. Tracking the accepted launch without starting a second task.`);
    if (startup?.failed) {
      let cleanup = { success: false, error: `Retained resume container ${resumedContainer} and snapshot image ${result.snapshotImage || '(none reported)'}.` };
      if (result.mode === RESUME_MODES.DOCKER_SNAPSHOT && typeof runner?.cleanupFailedResumeSnapshot === 'function') {
        try {
          cleanup = await runner.cleanupFailedResumeSnapshot(result, cleanupOptions);
        } catch (error) {
          cleanup.error += ` Cleanup failed: ${error?.message || error}`;
        }
      }
      const error = `${startup.error || `Automatic recovery could not start: exit ${startup.exitCode}.`}${cleanup?.success ? '' : ` ${cleanup?.error || 'Resume artifact cleanup failed.'}`}`;
      console.warn(`[session-kill-resume] ${error}`);
      return { ...miss(IN_PLACE_SKIP_REASONS.STARTUP_FAILED), error, exitCode: startup.exitCode, snapshotImage: result.snapshotImage || null };
    }
  }
  // Issue #2889: the replacement runs on the snapshot image, which holds every
  // file of the stopped original; keeping the original doubles the disk used.
  let originalRemoved = false;
  if (result.mode === RESUME_MODES.DOCKER_SNAPSHOT && typeof runner?.removeReplacedResumeOriginal === 'function') {
    const removal = await Promise.resolve()
      .then(() => runner.removeReplacedResumeOriginal(result, cleanupOptions))
      .catch(error => ({ removed: false, error: error?.message || String(error) }));
    originalRemoved = removal?.removed === true;
    if (originalRemoved) console.log(`[session-kill-resume] Removed ${decision.containerName}: its files continue in ${resumedContainer} (image ${result.snapshotImage || 'unknown'})`);
    else console.warn(`[session-kill-resume] ${removal?.error || `Kept ${decision.containerName}.`}`);
  }
  // Disk: a snapshot keeps what was written as image layers under a new, empty
  // writable layer, so that usage is carried; `docker-start` keeps the same
  // writable layer (only earlier carries remain); a relaunch starts over.
  const previousCarry = Number.isFinite(sessionInfo?.containerFilesystemInheritedBytes) ? sessionInfo.containerFilesystemInheritedBytes : null;
  const containerFilesystemInheritedBytes = result.mode === RESUME_MODES.DOCKER_SNAPSHOT ? getCarriedContainerDiskUsage(sessionInfo) : result.mode === RESUME_MODES.DOCKER_START ? previousCarry : null;
  if (verbose && Number.isFinite(containerFilesystemInheritedBytes)) {
    console.log(`[VERBOSE] In-place resume of ${sessionName}: ${containerFilesystemInheritedBytes} writable-layer bytes carried into ${sessionId}'s disk allowance`);
  }
  return {
    resumed: true,
    reason: result.mode === RESUME_MODES.DOCKER_SNAPSHOT ? 'resumed-in-place' : `resumed-${result.mode || 'unknown'}`,
    sessionId,
    executionUuid: result.uuid || decision.identifier,
    mode: result.mode || null,
    snapshotImage: result.snapshotImage || null,
    containerName: resumedContainer || null,
    originalRemoved,
    containerFilesystemInheritedBytes,
    resourceLimitReapplyError,
  };
}
