/** Docker task retention and cleanup decisions when the monitor observes an exit. */
import { removeSnapshotImages, snapshotImagesForContainer } from '../kill-recovery-snapshot-cleanup.mjs';
import { isSessionPaused, isStoppedDockerState } from '../pause.mjs';
import { classifySessionOutcome } from '../../logging/work-session-formatting.mjs';

export const DEFAULT_DOCKER_TASK_CONTAINER_KEEP_POLICY = 'on-failure';
export const DOCKER_TASK_CONTAINER_KEEP_POLICIES = ['always', 'on-failure', 'never'];
export function resolveDockerTaskContainerKeepPolicy({ env = process.env, verbose = false } = {}) {
  const raw = String(env?.HIVE_MIND_KEEP_TASK_CONTAINER || '')
    .trim()
    .toLowerCase();
  if (!raw) return DEFAULT_DOCKER_TASK_CONTAINER_KEEP_POLICY;
  if (DOCKER_TASK_CONTAINER_KEEP_POLICIES.includes(raw)) return raw;
  if (verbose) {
    console.log(`[VERBOSE] Invalid HIVE_MIND_KEEP_TASK_CONTAINER='${raw}', using '${DEFAULT_DOCKER_TASK_CONTAINER_KEEP_POLICY}'`);
  }
  return DEFAULT_DOCKER_TASK_CONTAINER_KEEP_POLICY;
}

function isSuccessfulTaskCompletion({ exitCode = null, status = null, command = null } = {}) {
  const outcome = classifySessionOutcome({ exitCode, status, command });
  return outcome.noChanges || (exitCode === 0 && !outcome.failed && ['executed', 'completed'].includes(status));
}
function formatDockerTaskContainerKeptSection({ containerName, keepPolicy }) {
  return ['*Docker container kept*', `Container: \`${containerName}\``, `Policy: \`HIVE_MIND_KEEP_TASK_CONTAINER=${keepPolicy}\``, `Inspect: \`docker inspect --format '{{.State.Status}}' ${containerName}\``, `Preserve before cleanup: \`hive-manager tasks backup-container ${containerName} --output backup-${containerName}\``].join('\n');
}
export function buildDockerTaskContainerCompletionAction({ sessionName, sessionInfo, exitCode = null, status = null, env = process.env, verbose = false, containerRemoved = false, dockerState = null, preservation } = {}) {
  if (sessionInfo?.isolationBackend !== 'docker' || isSessionPaused(sessionInfo)) {
    return { applies: false, containerName: null, keepPolicy: null, shouldRemove: false, extraSection: '' };
  }
  const containerName = sessionInfo.dockerContainerName || sessionInfo.sessionId || sessionName || null;
  if (!containerName) {
    return { applies: false, containerName: null, keepPolicy: null, shouldRemove: false, extraSection: '' };
  }
  const keepPolicy = resolveDockerTaskContainerKeepPolicy({ env, verbose });
  const successful = isSuccessfulTaskCompletion({ exitCode, status, command: sessionInfo.command });
  // Policy alone cannot establish that interrupted edits and local commits
  // are safe to delete. The manager verifies the stopped task backup.
  const preserved = dockerState === 'exited' && !containerRemoved && preservation?.name === containerName && preservation.uuid === sessionInfo.executionUuid && preservation.exitCode === exitCode && /^[a-f0-9]{64}$/u.test(preservation.id) && typeof preservation.current === 'function';
  const shouldKeep = !preserved || Boolean(sessionInfo.evidencePending || sessionInfo.retainedHead || sessionInfo.worker?.ahead > 0 || sessionInfo.worker?.dirty || sessionInfo.worker?.untracked) || sessionInfo.stopPending || sessionInfo.stopRequestedByUser || keepPolicy === 'always' || !successful;
  const resumeAvailable = shouldKeep && !containerRemoved && isStoppedDockerState(dockerState) && (Boolean(sessionInfo.stopPending || sessionInfo.stopRequestedByUser) || !successful);
  // Issue #2889: the snapshot images of the container's resume chain go with it.
  const snapshotImages = [...new Set([...snapshotImagesForContainer(containerName), ...(Array.isArray(sessionInfo.killRecoverySnapshotImages) ? sessionInfo.killRecoverySnapshotImages : [])])];
  // A missing container cannot establish preservation of its snapshot chain.
  if (containerRemoved && verbose) console.log(`[VERBOSE] Docker task container '${containerName}' was already removed by start-command; retaining any snapshot images`);
  return {
    applies: true,
    containerName,
    keepPolicy,
    successful,
    preservation,
    resumeAvailable,
    shouldRemove: !shouldKeep,
    containerRemoved,
    snapshotImages,
    extraSection: shouldKeep && !containerRemoved && isStoppedDockerState(dockerState) ? [...(sessionInfo.evidencePending ? ['Development log evidence pending retrieval.'] : []), formatDockerTaskContainerKeptSection({ containerName, keepPolicy: sessionInfo.stopRequestedByUser ? 'stopped by request' : keepPolicy }), ...(resumeAvailable ? [`Resume: \`/resume ${sessionName}\``] : [])].join('\n') : '',
  };
}

export function retainStoppedDockerTask(info, status, action) {
  if (!action?.resumeAvailable || info.killRecoverySessionId) return;
  info.retainedForResume = true;
  if (status?.sessionName) info.dockerContainerName = status.sessionName;
}

export async function applyDockerTaskContainerCompletionAction(action, { verbose = false, removeDockerContainer = null, removeImages = removeSnapshotImages, sessionInfo = null } = {}) {
  if (!action?.applies || !action.containerName) return;
  if (!action.shouldRemove && !action.containerRemoved) {
    if (!sessionInfo?.retainedForResume && !sessionInfo?.killRecoveryContainerName) await action.deferCodexFork?.();
    return;
  }
  // Issue #2889: a `docker start` recovery now runs in this container.
  if (sessionInfo?.killRecoveryContainerName === action.containerName) {
    if (verbose) console.log(`[VERBOSE] Keeping docker task container '${action.containerName}': its recovery runs in it`);
    return;
  }
  try {
    const removeFn =
      removeDockerContainer ||
      (async (containerName, removeVerbose) => {
        const runner = await import('../../docker/isolation/index.mjs');
        return runner.removeDockerContainer(containerName, removeVerbose, { force: false });
      });
    if (!action.containerRemoved && (!action.successful || !action.preservation || !(await action.preservation.current()))) {
      await action.deferCodexFork?.();
      return;
    }
    const result = action.containerRemoved ? { success: true } : await removeFn(action.preservation.id, verbose);
    // Both docker start and a snapshot recovery reuse the original bind mount.
    let settled = false;
    if (!sessionInfo?.killRecoveryContainerName) {
      if (result?.success) settled = (await action.removeCodexFork?.()) === true;
      else await action.deferCodexFork?.();
    }
    if (!action.shouldRemove || action.containerRemoved) return settled;
    if (result?.success && action.snapshotImages?.length) await removeImages(action.snapshotImages, { executionUuid: action.preservation.uuid, verbose });
    if (verbose) {
      if (result?.success) {
        console.log(`[VERBOSE] Removed docker task container '${action.containerName}' after terminal session completion`);
      } else {
        console.log(`[VERBOSE] Could not remove docker task container '${action.containerName}': ${result?.error || 'unknown error'}`);
      }
    }
    return settled;
  } catch (error) {
    if (!sessionInfo?.killRecoveryContainerName) await action.deferCodexFork?.();
    if (verbose) {
      console.log(`[VERBOSE] Could not remove docker task container '${action.containerName}': ${error?.message || error}`);
    }
  }
}
