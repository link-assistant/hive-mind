import { confirmedDockerResult } from '../receipt.mjs';
import { releaseFormalAiSidecarForTask } from '../../formal-ai/isolation.mjs';
import { releaseRouterForTask } from '../../router/task-isolation.mjs';
import { cleanupPreparedDockerHostPaths } from './mounts.mjs';

// Only pass prepared paths before attempting a start. Once a container could
// have written the fork it must go through the normal failed-launch merge.
export async function cleanupFailedLaunch({ prepared, router, sidecar, sessionId, env, verbose, releaseRouter, releaseFormal }) {
  let clean = true;
  try {
    await prepared?.discardUnlaunchedFork?.();
  } catch {
    clean = false;
  }
  const paths = await cleanupPreparedDockerHostPaths(prepared?.created);
  // Both wrappers catch release errors. Attempt both even when disposal failed.
  const grant = await releaseRouterForTask({ router, sessionId, env, verbose, release: releaseRouter });
  const lease = await releaseFormalAiSidecarForTask({ sidecar, sessionId, env, verbose, release: releaseFormal });
  const revoked = !router || router.external === true || Boolean(router.tokenId && confirmedDockerResult(grant) && grant.revoked === true);
  const released = !sidecar || (confirmedDockerResult(lease) && Number.isSafeInteger(lease.leaseCount) && lease.leaseCount >= 0);
  return clean && paths && revoked && released;
}
