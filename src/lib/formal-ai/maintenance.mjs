/**
 * Background maintenance for the Formal AI sidecar and the agentic CLIs
 * (issue #2146, PR #2147 review).
 *
 * One periodic tick performs the idle-only duties the review asked for, in the
 * only order that is safe:
 *
 *   1. **Reconcile and stop.** Drop leases whose task container is gone and, if
 *      nothing is left, stop the sidecar. Must run first — the update and the
 *      CLI refresh both require an idle host, and a crashed task would
 *      otherwise keep the sidecar alive forever.
 *   2. **Unload the image** once Formal AI has been unused for
 *      `HIVE_MIND_FORMAL_AI_UNLOAD_AFTER` (issue #2305). Runs before the
 *      update so an unused host is never offered a new release.
 *   3. **Update the Formal AI image**, including the non-destructive memory
 *      migration, while the sidecar is stopped — only on hosts that used
 *      Formal AI recently (issue #2305).
 *   4. **Refresh the agentic CLIs**, which is throttled independently because
 *      it queries the npm registry.
 *
 * Every step is best-effort: maintenance must never take the bot down, and a
 * failure is reported and retried on the next tick rather than thrown.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2146
 * @see https://github.com/link-assistant/hive-mind/issues/2305
 */

import fs from 'node:fs';

import { updateAgenticClisWhenIdle } from '../agents/cli/agentic-cli-updater.mjs';
import { dockerErrorMessage, startSidecarMaintenance } from '../docker/sidecar.mjs';
import { reconcileFormalAiSidecar, resolveFormalAiSidecarStatePath, stopFormalAiSidecar, withFormalAiSidecarLock } from './sidecar.mjs';
import { unloadIdleFormalAiSidecar } from './unload.mjs';
import { updateFormalAiSidecarWhenIdle } from './updater.mjs';

/** Default gap between maintenance ticks. */
export const DEFAULT_FORMAL_AI_MAINTENANCE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Stop the sidecar when no Formal AI task holds a lease any more.
 *
 * This is what turns "the task finished" into "the container is gone" without
 * having to hook every completion path: a lease is only live while its task
 * container is, so a finished, killed or crashed task all converge here.
 *
 * @returns {Promise<{leaseCount: number, stopped: boolean}>}
 */
export const stopIdleFormalAiSidecar = async ({ env = process.env, run, log = null, verbose = false, lockOptions = {} } = {}) =>
  withFormalAiSidecarLock(
    async () => {
      const { leaseCount, container } = await reconcileFormalAiSidecar({ env, run, log, verbose });
      if (leaseCount > 0 || !container.exists) return { leaseCount, stopped: false };
      const { stopped } = await stopFormalAiSidecar({ env, run, log, verbose, reason: 'no Formal AI tasks running' });
      return { leaseCount: 0, stopped };
    },
    { env, log, ...lockOptions }
  );

/**
 * Run one maintenance tick.
 *
 * @returns {Promise<{idle: object, unload: object|null, formalAi: object|null, agenticClis: object|null, errors: object[]}>}
 */
export const runFormalAiMaintenanceTick = async ({ env = process.env, run, log = null, verbose = false, updateFormalAi = updateFormalAiSidecarWhenIdle, updateClis = updateAgenticClisWhenIdle, stopIdle = stopIdleFormalAiSidecar, unloadIdle = unloadIdleFormalAiSidecar } = {}) => {
  const errors = [];
  const recordFailure = (stage, result) => {
    if (['failed', 'rolled-back'].includes(result?.status) || result?.failed?.length || result?.cleanup?.failed?.length || result?.cleanup?.error) {
      errors.push({ stage, error: dockerErrorMessage(result.error || result.cleanup?.error || result.status || 'maintenance incomplete') });
    }
  };

  let idle = { leaseCount: null, stopped: false };
  try {
    idle = await stopIdle({ env, run, log, verbose });
  } catch (error) {
    errors.push({ stage: 'stop-idle', error: dockerErrorMessage(error) });
  }

  let unload = null;
  try {
    unload = await unloadIdle({ env, run, log, verbose });
    recordFailure('unload-idle', unload);
  } catch (error) {
    errors.push({ stage: 'unload-idle', error: dockerErrorMessage(error) });
  }

  let formalAi = null;
  try {
    formalAi = await updateFormalAi({ env, run, log, verbose });
    recordFailure('formal-ai-update', formalAi);
  } catch (error) {
    errors.push({ stage: 'formal-ai-update', error: dockerErrorMessage(error) });
  }

  let agenticClis = null;
  try {
    agenticClis = await updateClis({ env, run, log, verbose });
    recordFailure('agentic-cli-update', agenticClis);
  } catch (error) {
    errors.push({ stage: 'agentic-cli-update', error: dockerErrorMessage(error) });
  }

  if (log && errors.length > 0) await log(`⚠️ Formal AI maintenance tick had ${errors.length} problem(s): ${errors.map(entry => `${entry.stage}: ${entry.error}`).join('; ')}`);
  if (verbose && log) await log(`[VERBOSE] formal-ai-maintenance: leases=${idle.leaseCount ?? 'unknown'} stopped=${idle.stopped} unload=${unload?.status ?? 'skipped'} update=${formalAi?.status ?? 'skipped'} clis=${agenticClis?.status ?? 'skipped'}`);
  return { idle, unload, formalAi, agenticClis, errors };
};

const skipStep = async () => null;

/**
 * Only the idle duties — stop a sidecar no task leases, unload an image unused
 * past `HIVE_MIND_FORMAL_AI_UNLOAD_AFTER` — for `hive` and `solve` run without
 * the bot (issue #3282). They launch Formal AI tasks too, so they offload it
 * too; updating images and CLIs under their own workers stays the bot's job.
 *
 * A host where Formal AI never ran has no sidecar record and is skipped, so a
 * Codex or Claude run never calls Docker for it.
 *
 * @returns {Promise<object|null>} the tick result, or null when skipped
 */
export const runFormalAiIdleDuties = async ({ env = process.env, fsImpl = fs, runTick = runFormalAiMaintenanceTick, ...options } = {}) => {
  const ranHere = await fsImpl.promises.access(resolveFormalAiSidecarStatePath(env)).then(
    () => true,
    () => false
  );
  if (!ranHere) return null;
  return runTick({ env, ...options, updateFormalAi: skipStep, updateClis: skipStep });
};

/**
 * Start the periodic maintenance timer.
 *
 * The timer is unref'd so it never keeps the process alive on shutdown.
 *
 * @returns {{stop: () => void}}
 */
export const startFormalAiMaintenance = ({ env = process.env, log = null, verbose = false, intervalMs = DEFAULT_FORMAL_AI_MAINTENANCE_INTERVAL_MS, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, runTick = runFormalAiMaintenanceTick } = {}) => startSidecarMaintenance({ runTick, logPrefix: 'formal-ai-maintenance', env, log, verbose, intervalMs, setIntervalImpl, clearIntervalImpl });

export default { DEFAULT_FORMAL_AI_MAINTENANCE_INTERVAL_MS, runFormalAiIdleDuties, runFormalAiMaintenanceTick, startFormalAiMaintenance, stopIdleFormalAiSidecar };
