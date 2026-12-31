import { boundedProbe, observeWork } from '../../runtime/probe-deadline.mjs';
import { claimLaunchStop, clearLaunchStop } from '../stop-request.mjs';

// Poll one Docker inventory, independent of the slow per-task diagnostics,
// log uploads and recovery runs in the regular monitor.
export function createStopWatch({ sessions, getRunner, stop, check, busy, onError, signal, inventoryTimeoutMs = 5500 }) {
  const running = new Set();
  let scanning = false;
  async function visit(name, info, live, runner) {
    if (busy.has(name) || running.has(name) || info.retainedForResume || info.completionNotifiedAt) return;
    running.add(name);
    const finished = observeWork('stop visit', name);
    try {
      const session = info.sessionId || name;
      const request = await claimLaunchStop(session);
      if (signal?.aborted || sessions.get(name) !== info) return;
      if (request && (request.resumeCount ?? 0) < (info.stopResumeCount ?? 0)) {
        // The bot adopted an explicit resume before this old request arrived.
        await clearLaunchStop(session);
        return;
      }
      const intent = request?.force ? { ...info.stopPending, ...request } : info.stopPending || request;
      const container = info.dockerContainerName || session;
      if (request?.executionUuid && info.executionUuid !== request.executionUuid) return;
      const exhausted = intent?.exitObserved || (intent?.stopAttempts && (info.isolationBackend !== 'docker' || (!runner.stopDockerExecution && intent.stopAttempts >= 2)));
      if (intent && (intent.dispatchedAt || intent.stopAttempts >= 2) && live?.has(container) && !request?.force) return;
      if (intent && !exhausted && !busy.has(name)) {
        // An execution can be registered before Docker creates its container.
        // Leave the request pending until there is something to signal.
        if (info.launchPending && info.isolationBackend === 'docker' && live && !live.has(container)) return;
        if (info.launchPending && !info.executionUuid) {
          const status = await boundedProbe('stop status', () => runner.querySessionStatus(session), AbortSignal.timeout(inventoryTimeoutMs), session);
          if (signal?.aborted || !status?.uuid || sessions.get(name) !== info || info.stopDeliveredAt) return;
          info.executionUuid = status.uuid;
        }
        const result = await stop(name, { ...intent, runner, deliver: true, signal });
        if (request && result.success && !result.pending && !busy.has(name)) await clearLaunchStop(session);
        return;
      }
      if (!info.launchPending && info.isolationBackend === 'docker' && live && !live.has(container)) await check(name);
    } finally {
      finished();
      running.delete(name);
    }
  }
  return async () => {
    if (scanning || signal?.aborted) return;
    scanning = true;
    const finished = observeWork('stop scan');
    try {
      const entries = [...sessions].filter(([, info]) => info.isolationBackend && !info.retainedForResume && !info.completionNotifiedAt);
      if (!entries.length) return;
      const runner = await getRunner();
      const names = entries.some(([, info]) => info.isolationBackend === 'docker')
        ? await boundedProbe('stop inventory', () => runner.listRunningDockerNames?.(), AbortSignal.timeout(inventoryTimeoutMs)).catch(error => {
            onError(error);
            return null;
          })
        : null;
      const live = names && new Set(names);
      // Release the scan guard after inventory. A slow stop must not delay
      // checking other tasks on the next tick. visit guards individual tasks.
      return Promise.all(entries.map(([name, info]) => visit(name, info, live, runner).catch(onError)));
    } finally {
      finished();
      scanning = false;
    }
  };
}

export function scheduleMonitor(runMonitor, intervalMs, options) {
  const onError = error => console.error('[session-monitor] Fast stop check failed:', error.message);
  const watch = createStopWatch({ ...options, onError });
  let next = Date.now() + intervalMs;
  return setInterval(
    () => {
      watch().catch(onError);
      if (Date.now() >= next) {
        next = Date.now() + intervalMs;
        runMonitor();
      }
    },
    Math.min(intervalMs, 1500)
  );
}
