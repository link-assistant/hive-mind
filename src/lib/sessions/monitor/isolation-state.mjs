/** Isolation-state reconciliation; terminal evidence is scoped to each attempt. */
import { boundedProbe } from '../../runtime/probe-deadline.mjs';
import { linkAgentId } from '../../../recovery/identity.mjs';
import { recoveryBlocked } from '../../../recovery/ownership.mjs';
import { hasCgroupOom } from '../../../recovery/oom.mjs';
import { scopeRecoveryFooter } from '../recovery-footer.mjs';
import { classifyExitStatus, normalizeExitCode } from '../status.mjs';
import { isDockerIsolation, resolveOomKilledState, resolveStaleExecutingState } from './stale-executing.mjs';
import { clearUnverifiedDockerTerminalMarker, shouldDeferUnverifiedDockerTerminal } from './docker-terminal.mjs';
import { isIndeterminateDockerState, isSessionPaused, isStoppedDockerState, reconcileDockerPause } from '../pause.mjs';
import { clearStatusQueryErrors, getStatusQueryError, resolveStatusQueryFailure } from './status-query.mjs';

export async function getIsolationSessionState(sessionName, sessionInfo, options = {}) {
  const { verbose = false, statusProvider = null, exitFromLog: providedExitFromLog = null, backendAlive = null, sessionRunning = null } = options;
  const sessionId = sessionInfo.sessionId || sessionName;
  const persistSnapshot = options.persistSnapshot || (() => {});
  let runner = null;
  try {
    runner = options.runnerProvider ? await options.runnerProvider() : await import('../../docker/isolation/index.mjs');
    const exitFromLog = scopeRecoveryFooter(providedExitFromLog || runner.readSessionExitFromLog, sessionInfo);
    const statusId = sessionInfo.isolationBackend === 'docker' ? sessionInfo.executionUuid || sessionId : sessionId;
    let statusResult = await boundedProbe('session status', () => (statusProvider ? statusProvider(sessionId, sessionInfo) : runner.querySessionStatus(statusId, verbose)), AbortSignal.timeout(options.probeTimeoutMs ?? 30000), sessionId);
    if (statusResult?.exists) await linkAgentId(sessionInfo, statusResult.uuid, options);
    if (isDockerIsolation(sessionInfo, statusResult)) {
      // An operator resume can leave both the old exit and footer intact.
      // Recheck the immutable ID before acting on either.
      const observed = sessionInfo.observedContainerId;
      const current = observed && (await runner.inspectDockerContainerState?.(observed, verbose));
      if (sessionInfo.adoptedDocker && ['exited', 'dead'].includes(current) && !sessionInfo.stopRequestedByUser) {
        const exit = await runner.readGatedExit?.(observed);
        if (!exit || !Number.isFinite(exit.finished)) return { running: true, status: 'unknown', exitCode: null, deferred: true };
        const status = classifyExitStatus(exit.code);
        return { running: false, status, exitCode: exit.code, statusResult: { uuid: statusId, exists: true, dockerState: current, status, exitCode: exit.code, endTime: new Date(exit.finished).toISOString() } };
      }
      if (['running', 'restarting'].includes(current) && (sessionInfo.adoptedDocker || !runner.isExecutingSessionStatus?.(statusResult?.status))) {
        return { running: true, status: 'executing', exitCode: null, statusResult: { uuid: statusId, exists: true, status: 'executing', exitCode: null, dockerState: current } };
      }
      const reported = statusResult?.dockerState;
      const containerName = (observed && current !== 'removed' && sessionInfo.dockerContainerName) || sessionInfo.containerName || statusResult?.sessionName || sessionInfo.dockerContainerName || statusResult?.processIds?.containerId || sessionId;
      const history = [...new Set([...(sessionInfo.sessionNameHistory || []), ...(statusResult?.sessionNameHistory || [])])];
      const identityChanged = sessionInfo.dockerContainerName !== containerName || history.length !== (sessionInfo.sessionNameHistory?.length || 0);
      sessionInfo.dockerContainerName = containerName;
      if (history.length) sessionInfo.sessionNameHistory = history;
      if (identityChanged && options.reconcilePause) persistSnapshot();
      let dockerState = current && current !== 'removed' ? current : reported && reported !== 'unknown' ? reported : await runner.inspectDockerContainerState?.(containerName, verbose);
      if ((!dockerState || dockerState === 'unknown') && statusResult?.paused === true) dockerState = 'paused';
      if (dockerState === 'removed' && statusResult?.processIds?.containerId && statusResult.processIds.containerId !== containerName) {
        dockerState = await runner.inspectDockerContainerState?.(statusResult.processIds.containerId, verbose);
        if (dockerState === 'running') return { running: true, exitCode: null, status: 'executing', statusResult };
      }
      if (dockerState === 'removed' && runner.isExecutingSessionStatus?.(statusResult?.status) && !sessionInfo.stopRequestedByUser) {
        const path = statusResult.logPath || sessionInfo.logPath;
        const footer = path && (await exitFromLog?.(path, { verbose }));
        // A missing name alone cannot disprove an executing record. If Docker
        // confirms the entire family is gone, retain the normal stale/OOM probes.
        if (!footer?.finished && (!runner.listRunningDockerNames || (await recoveryBlocked({ sessionName, sessionInfo, runner })))) {
          return { running: true, exitCode: null, status: statusResult.status, statusResult };
        }
      }
      if (isStoppedDockerState(dockerState) && reported !== dockerState) statusResult = { ...statusResult, dockerState };
      const wasPaused = isSessionPaused(sessionInfo);
      if (options.reconcilePause) {
        const changed = reconcileDockerPause(sessionInfo, dockerState, statusResult || {});
        if (changed) persistSnapshot();
      }
      if (dockerState === 'running' && sessionInfo.stopRequestedByUser && !sessionInfo.stopDeliveredAt && !sessionInfo.stopPending && options.reconcilePause) {
        delete sessionInfo.pausedTaskExited;
        delete sessionInfo.stopRequestedByUser;
        delete sessionInfo.stopRequestedBy;
        persistSnapshot();
      }
      if (dockerState === 'running' && runner.isExecutingSessionStatus?.(statusResult?.status)) statusResult = { ...statusResult, dockerState };
      if (dockerState === 'paused' || (isIndeterminateDockerState(dockerState) && isSessionPaused(sessionInfo))) return { running: true, exitCode: null, status: 'paused', statusResult };
      const externalStop = (statusResult?.stopRequestedAt || statusResult?.options?.stopRequestedAt) && [130, 137, 143].includes(normalizeExitCode(statusResult?.exitCode)) && !hasCgroupOom(statusResult);
      if ((wasPaused || sessionInfo.pausedTaskExited || sessionInfo.stopDeliveredAt || externalStop) && ['exited', 'dead', 'removed'].includes(dockerState)) {
        const exitCode = normalizeExitCode(statusResult?.exitCode);
        return { running: false, exitCode, status: 'stopped', statusResult: { ...statusResult, status: 'stopped', containerRemoved: dockerState === 'removed' } };
      }
    }
    // Issue #2303: a failed query is no outcome — keep tracking, then ask the backend itself.
    const queryError = getStatusQueryError(statusResult);
    if (queryError) return await resolveStatusQueryFailure(sessionName, sessionInfo, queryError, { runner, statusResult, exitFromLog, backendAlive, persistSnapshot, verbose });
    clearStatusQueryErrors(sessionInfo, persistSnapshot);
    if (statusResult?.exists && statusResult.status) {
      if (hasCgroupOom(statusResult)) {
        // Issue #2134: `oomKilled` is a *container* flag — the kernel sets it when any process in the cgroup is OOM-killed — so it is verified against the log footer and container liveness before a kill is announced.
        return await resolveOomKilledState(sessionName, sessionInfo, statusResult, {
          verbose,
          runner,
          exitFromLog,
          backendAlive,
          persistSnapshot,
        });
      }
      if (runner.isExecutingSessionStatus(statusResult.status)) {
        // Issue #1927: an `executing` status is not trusted blindly — verify the process is really alive. start-command can keep reporting `executing` after a kill, which is exactly how an OOM-killed /solve went unreported.
        const stale = await resolveStaleExecutingState(sessionName, sessionInfo, statusResult, { verbose, runner, exitFromLog, backendAlive, persistSnapshot });
        if (stale) {
          if (verbose) {
            console.log(`[VERBOSE] Session ${sessionName} reported '${statusResult.status}' but is actually terminated (${stale.reason}); treating as ${stale.status} (exit ${stale.exitCode})`);
          }
          // Rewrite the status payload so downstream completion formatting sees the real terminal status/exit code instead of the stale `executing`.
          const correctedStatus = stale.status || 'killed';
          const corrected = { ...statusResult, status: correctedStatus, exitCode: stale.exitCode, ...(stale.reason === 'backend-gone' && { backendGone: true }), endTime: statusResult.endTime || stale.endTime || null };
          return { running: false, exitCode: stale.exitCode, status: correctedStatus, statusResult: corrected, stale: true };
        }
        // Back to a plain `executing` report: any earlier unverified terminal failure was provisional and is now moot (issue #2117).
        clearUnverifiedDockerTerminalMarker(sessionInfo, persistSnapshot);
        return { running: true, exitCode: null, status: statusResult.status, statusResult };
      }
      if (runner.isTerminalSessionStatus(statusResult.status)) {
        const exitCode = statusResult.exitCode !== undefined ? statusResult.exitCode : null;
        const logPath = statusResult.logPath || sessionInfo?.logPath || null;
        // The log FOOTER is the authoritative terminal result. It is anchored on the `=====` separator (see parseSessionExitFooter), so — unlike the exit code `$ --status` derives from an unanchored full-log scan — it cannot be forged by output the wrapped command printed (issue #2117). Prefer it whenever it exists: that both recovers a real code from a missing/sentinel status (issue #1927) and overrides a fabricated one.
        const readFooter = exitFromLog || runner.readSessionExitFromLog;
        const footer = logPath && readFooter ? await readFooter(logPath, { verbose }) : null;
        // Issue #2303: start-command writes an `Exit Code: -1` footer when its watcher lost the container (`watcher-lost-container`). That sentinel is no real exit, so it must not skip the liveness check below.
        const unknownDockerFooter = footer?.finished && isDockerIsolation(sessionInfo, statusResult) && typeof runner.isUnknownDockerExitCode === 'function' && runner.isUnknownDockerExitCode(footer.exitCode);
        if (unknownDockerFooter && verbose) {
          console.log(`[VERBOSE] Session ${sessionName}: the log footer only carries the unknown docker exit ${footer.exitCode}; checking whether the container is still alive (issue #2303)`);
        }
        if (footer?.finished && !unknownDockerFooter) {
          const footerExitCode = footer.exitCode;
          const correctedStatus = classifyExitStatus(footerExitCode) || statusResult.status;
          if (verbose && normalizeExitCode(footerExitCode) !== normalizeExitCode(exitCode)) {
            console.log(`[VERBOSE] Session ${sessionName} reported terminal '${statusResult.status}' with exit ${exitCode}; the log footer says exit ${footerExitCode} (${correctedStatus}) and wins (issues #1927/#2117)`);
          }
          clearUnverifiedDockerTerminalMarker(sessionInfo, persistSnapshot);
          return { running: false, exitCode: footerExitCode, status: correctedStatus, statusResult: { ...statusResult, status: correctedStatus, exitCode: footerExitCode } };
        }
        // Issue #1939: a native docker session can report a terminal status ("executed") with the unknown exit-code sentinel (-1) while the container is still running. When the log footer above did not recover a real terminal exit, such a status is provisional — fall through to isSessionRunning() below, which cross-checks the live container via `docker inspect` before we notify the user the work finished.
        const dockerSession = isDockerIsolation(sessionInfo, statusResult);
        const ambiguousDockerTerminal = dockerSession && typeof runner.isUnknownDockerExitCode === 'function' && runner.isUnknownDockerExitCode(exitCode);
        // Issue #2117: a docker terminal FAILURE with no corroborating footer is provisional too — start-command can fabricate that exit code from the command's own output. Give the real footer a moment to appear instead of announcing a failure the run never had. Only a *freshly* reported end time can still be in that race, so an older terminal record is still reported without delay.
        const normalizedExitCode = normalizeExitCode(exitCode);
        const unverifiedDockerFailure = dockerSession && !ambiguousDockerTerminal && normalizedExitCode !== null && normalizedExitCode !== 0;
        if (unverifiedDockerFailure && shouldDeferUnverifiedDockerTerminal(sessionName, sessionInfo, { exitCode, endTime: statusResult.endTime || null, verbose, persistSnapshot })) {
          return { running: true, exitCode: null, status: statusResult.status, statusResult, deferred: true };
        }
        // Issue #2134: even after the grace window, a container that is verifiably still alive cannot have produced a terminal failure — the same liveness ladder used for `oomKilled` applies here, so no kill is announced while the working session keeps running (that is exactly what #2134 reported).
        if (unverifiedDockerFailure) {
          const probe = backendAlive || runner.checkBackendSessionAlive;
          let alive = null;
          if (probe && sessionInfo?.isolationBackend) {
            try {
              alive = await probe(sessionInfo.dockerContainerName || sessionId, sessionInfo.isolationBackend, verbose);
            } catch {
              alive = null;
            }
          }
          if (probe && alive == null && !isStoppedDockerState(statusResult.dockerState)) return { running: true, exitCode: null, status: null, statusResult, deferred: true, unverifiedRunning: true };
          if (alive === true) {
            if (verbose) {
              console.log(`[VERBOSE] Session ${sessionName} reported terminal '${statusResult.status}' with exit ${exitCode}, but its docker backend is still alive; keeping the session tracked (issue #2134)`);
            }
            return { running: true, exitCode: null, status: statusResult.status, statusResult, deferred: true };
          }
        }
        if (!ambiguousDockerTerminal) {
          clearUnverifiedDockerTerminalMarker(sessionInfo, persistSnapshot);
          return { running: false, exitCode, status: statusResult.status, statusResult };
        }
      }
    }
    // The status record is unavailable (no `exists`/`status`). Fall back to a direct backend liveness check. `sessionRunning` is injectable purely so
    // this path is testable without the real `$`/`screen` binaries; production
    // always uses the runner's real check.
    const checkRunning = sessionRunning || runner.isSessionRunning;
    const running = await checkRunning(sessionInfo.dockerContainerName || sessionId, {
      backend: sessionInfo.isolationBackend,
      verbose,
    });
    if (running == null && sessionInfo.isolationBackend === 'docker') return { running: true, exitCode: null, status: null, statusResult, deferred: true, unverifiedRunning: true };
    if (!running) {
      // Issue #1927: the `$ --status` record is unavailable (e.g. garbage-
      // collected while the bot was down) and the backend reports not-running.
      // Before declaring a bare null exit — which classifies as success — try
      // the log footer so a session that was killed while we were offline is
      // reported as the kill it was, not a silent success.
      const logPath = statusResult?.logPath || sessionInfo?.logPath || null;
      if (logPath) {
        const readFooter = exitFromLog || runner.readSessionExitFromLog;
        const footer = readFooter ? await readFooter(logPath, { verbose }) : null;
        if (footer?.finished) {
          const correctedStatus = classifyExitStatus(footer.exitCode) || (footer.exitCode === 0 ? 'executed' : 'failed');
          if (verbose) {
            console.log(`[VERBOSE] Session ${sessionName} has no live status record; recovered exit ${footer.exitCode} (${correctedStatus}) from log footer`);
          }
          return { running: false, exitCode: footer.exitCode, status: correctedStatus, statusResult: { ...(statusResult || {}), status: correctedStatus, exitCode: footer.exitCode, endTime: statusResult?.endTime || footer.endTime || null } };
        }
      }
    }
    return {
      running,
      ...(running === false && { backendGone: true }),
      exitCode: running ? null : (statusResult?.exitCode ?? null),
      status: statusResult?.status || null,
      statusResult,
    };
  } catch (error) {
    const message = error?.message || String(error);
    if (verbose) {
      console.error(`[VERBOSE] Error refreshing isolated session ${sessionId}: ${message}`);
    }
    try {
      const exitFromLog = scopeRecoveryFooter(providedExitFromLog || runner?.readSessionExitFromLog || null, sessionInfo);
      return await resolveStatusQueryFailure(sessionName, sessionInfo, message, { runner, exitFromLog, backendAlive, persistSnapshot, verbose });
    } catch {
      return { running: false, exitCode: null, status: null, statusResult: null };
    }
  }
}
