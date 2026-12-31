// Telegram and hive-manager can observe the same stop concurrently. The
// session store has one writer, so keep dispatch receipts separately.
import { join, resolve } from 'node:path';
import { readRecord, writeEvidence } from '../../../recovery/evidence-file.mjs';
import { withSharedAuthRefreshLock } from '../../auth/shared-auth-refresh-lock.mjs';
import { taskUuidPattern } from '../../cli/tasks/launch-failure.mjs';
import { prepareStorageDirectory } from '../../runtime/storage-directory.mjs';
import { resolveBotStateDir } from '../../sessions/store.mjs';
import { requestLaunchStop } from '../../sessions/stop-request.mjs';
import { stopDockerExecution } from './stop.mjs';

export async function coordinatedDockerStop(intent, options) {
  const { executionUuid: uuid } = intent;
  if (!taskUuidPattern.test(uuid || '')) return stopDockerExecution({ ...intent, executionUuid: null }, options);
  const directory = resolve(resolveBotStateDir(), 'stop-attempts');
  const file = uuid + '.json';
  const started = globalThis.performance.now();
  const deliver = async () => {
    let previous = await readRecord(join(directory, file)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const resumeCount = intent.resumeCount ?? 0;
    const recorded = previous?.resumeCount ?? 0;
    if (!Number.isSafeInteger(resumeCount) || !Number.isSafeInteger(recorded) || recorded < 0 || resumeCount < recorded || (previous && previous.executionUuid !== uuid)) throw new Error('Invalid or stale Docker attempt');
    // Explicit resume retains the UUID and may even reuse the container.
    // A newer attempt must not inherit a receipt or authorization for force.
    if (resumeCount > recorded) previous = null;
    if (previous !== null) {
      if (!previous || previous.container !== intent.container || (intent.containerId && previous.containerId && intent.containerId !== previous.containerId) || (intent.startedAt && previous.startedAt && intent.startedAt !== previous.startedAt)) throw new Error('Stop receipt belongs to a different container or attempt');
      intent.containerId ||= previous.containerId;
      intent.startedAt ||= previous.startedAt;
      if (!intent.force || previous.force) {
        intent.stopAttempts = Math.max(intent.stopAttempts || 0, previous.stopAttempts || 0);
        intent.dispatchedAt ||= previous.dispatchedAt;
        // A new graceful request must not inherit authority to send KILL.
        if (previous.force && !intent.force) intent.stopAttempts = 2;
      }
    }
    const persist = async () => {
      const { executionUuid, container, containerId, startedAt, force, stopAttempts, dispatchedAt } = intent;
      await writeEvidence(directory, file, { resumeCount, executionUuid, container, containerId, startedAt, force, stopAttempts, dispatchedAt });
    };
    if (!previous) await persist();
    const coordination = Math.ceil(globalThis.performance.now() - started);
    const result = await stopDockerExecution(intent, {
      ...options,
      save: async () => {
        await persist();
        await options.save?.();
      },
    });
    result.timings.coordination = coordination;
    return result;
  };
  try {
    await prepareStorageDirectory(directory);
    // In production the kernel releases ownership on process death. Keep
    // the journal on clients without Linux advisory locking too.
    if (process.platform !== 'linux') return await deliver();
    return await withSharedAuthRefreshLock({ directory, lockName: uuid + '.lock', waitMs: 1500, signal: options.signal }, deliver);
  } catch (error) {
    return { success: false, pending: true, interrupted: true, backend: 'docker', state: 'unknown', stage: 'coordination', retry: true, timings: { coordination: Math.ceil(globalThis.performance.now() - started) }, warning: 'Stop ownership or receipt unavailable (' + (error.code || error.name) + '). Verify the same execution before retry.' };
  }
}

export async function stopByIdentity(status, { force = false, timeoutSeconds, signal, sessionId } = {}) {
  const { uuid: executionUuid, sessionName: container } = status;
  const intent = { resumeCount: status.resumeCount ?? status.options?.resumeCount ?? 0, executionUuid, container, containerId: status.processIds?.containerId || status.options?.containerId, stopAttempts: 0, force, timeoutSeconds };
  if (!taskUuidPattern.test(executionUuid || '') || !container) throw new Error('Missing Docker execution identity');
  await requestLaunchStop(sessionId || container, force, timeoutSeconds, intent);
  return coordinatedDockerStop(intent, { current: () => true, signal });
}
