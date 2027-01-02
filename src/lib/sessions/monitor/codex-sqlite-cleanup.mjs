import { join, basename, dirname } from 'node:path';
import { confirmedRemoval } from '../../../codex-state/receipt.mjs';
import { lstat, unlink } from 'node:fs/promises';
import { writerGeneration } from '../../../codex-state/writer.mjs';
import { databaseBytes } from '../../../codex-state/capacity.mjs';
import { writeEvidence } from '../../../recovery/evidence-file.mjs';
/** Codex SQLite fork settlement for retained and launch-unobserved tasks. */
import { readSettlement, settlementDue } from '../../../codex-state/settlement.mjs';
import { finishCodexTask } from '../../../codex-state/forks.mjs';
import { awaitForkRemoval, dockerForkRoot, writerMayBeAlive } from '../../docker/isolation/failed-launch-cleanup.mjs';

export async function markFinalizing(sessionInfo, sessionName, homeDir) {
  if (sessionInfo.isolationBackend !== 'docker' || (sessionInfo.tool && sessionInfo.tool !== 'codex')) return;
  const sessionId = sessionInfo.dockerContainerName || sessionInfo.containerName || sessionName;
  const root = await dockerForkRoot({ sessionId, homeDir });
  if (root) await writeEvidence(root, '.finalizing', { sessionId, execution: sessionInfo.executionUuid });
}

export async function prepareCodexForkCompletionCleanup({ action, sessionInfo, statusResult, logEvent, onFinalizing, persist, launchUnobserved = false, homeDir, verbose = false, runner = {} }) {
  if (!action?.applies || (sessionInfo?.tool && sessionInfo.tool !== 'codex')) return;
  const identity = { sessionName: action.containerName, executionUuid: sessionInfo?.executionUuid, launchAttempt: sessionInfo?.launchAttempt, endedAt: sessionInfo?.terminalObservation?.endedAt };
  const onTiming = timing => {
    if (sessionInfo?.terminalObservation) sessionInfo.terminalObservation.historyTiming = { queueMs: timing.queueMs, lockWaitMs: timing.lockWaitMs, holdMs: timing.holdMs, elapsedMs: timing.elapsedMs, outcome: timing.outcome };
    logEvent?.('session_history_finalized', { ...identity, ...timing });
  };
  const options = { owner: sessionInfo?.privateCodex ? sessionInfo.requesterUserId : undefined, homeDir, onTiming, sessionId: action.containerName, verbose: verbose || process.env.HIVE_MIND_CODEX_SQLITE_DEBUG === '1' };
  const observed = sessionInfo?.terminalObservation;
  const root = await dockerForkRoot(options);
  if (!root) {
    if ((!sessionInfo?.privateCodex && !observed?.historyRemoval) || launchUnobserved) return;
    const { codexStatePaths } = await import('../../../codex-state/shared.mjs');
    const { homedir } = await import('node:os');
    const sessionId = action.containerName.replace(/(?:-resume-\d+)+$/u, '');
    if ((!sessionInfo.privateCodex || options.owner) && (await confirmedRemoval(codexStatePaths(homeDir ?? homedir()).sqlite, sessionId, observed?.historyRemoval, options.owner))) {
      action.applies = false;
      if (observed) observed.database = 'settled';
      return true;
    }
    logEvent?.('session_history_blocked', { ...identity, cause: 'MISSING_PRIVATE_RECEIPT' });
    await onFinalizing?.('Merging codex data... Private storage missing. Verify the archive and run hive-manager sqlite-reconcile --dry-run ' + sessionId);
    return false;
  }
  if (sessionInfo?.privateCodex) {
    const { privateAttempt } = await import('../../../codex-state/private.mjs');
    await writeEvidence(root, '.finalizing', { sessionId: action.containerName, execution: sessionInfo.executionUuid });
    if (!sessionInfo.requesterUserId || !(await privateAttempt(dirname(root).slice(0, -'-forks'.length), basename(root), sessionInfo.requesterUserId).catch(() => null))) {
      logEvent?.('session_history_blocked', { ...identity, cause: 'UNVERIFIED_PRIVATE_OWNER' });
      await onFinalizing?.('Merging codex data... Cannot verify private storage ownership. Inspect with hive-manager sqlite-reconcile --dry-run ' + action.containerName);
      return false;
    }
  }
  const writer = await writerGeneration(root);
  const inspect = async () => runner.inspectDockerContainerState?.(action.containerName, verbose);
  const state = await inspect().catch(() => null);
  // A stale footer or an observation timestamp alone cannot prove removal.
  action.containerRemoved = state === 'removed';
  let removed = action.containerRemoved;
  action.deferCodexFork = () => awaitForkRemoval(options);
  action.removeCodexFork = async () => {
    // The callback can run after a long delivery wait, across a restart
    // or after another container claimed the name.
    if ((await inspect().catch(() => null)) !== 'removed' || (await writerMayBeAlive(action.containerName, runner))) return action.deferCodexFork();
    removed = true;
    const verifyRemoved = async current => current.dev === dev && current.ino === ino && writer === (await writerGeneration(root)) && (await inspect()) === 'removed' && !(await writerMayBeAlive(action.containerName, runner, true));
    if (observed) {
      observed.database = 'waiting';
      observed.waitStartedAt = Date.now();
      delete observed.waitMs;
      await persist?.();
    }
    await withProgress(() =>
      finishCodexTask({
        ...options,
        verifyWriter: async current => {
          await acquired();
          return verifyRemoved(current);
        },
      })
    );
    // A concurrent reconciliation may have finished this same fork. A
    // missing directory alone, or a quarantined import, cannot prove it.
    const done = await confirmedRemoval(dirname(root).slice(0, -'-forks'.length), basename(root), { dev, ino, writer }, options.owner);
    if (observed) observed.database = done ? 'settled' : 'unconfirmed';
    await persist?.();
    return done;
  };
  // Only edit the original task card. A monitor restart may repeat the
  // merge, but must never send another message or overwrite a final receipt.
  const { dev, ino } = await lstat(root);
  const start = Date.now();
  let bytes;
  const update = async retry => {
    if (!observed || !sessionInfo.messageId || sessionInfo.completionNotifiedAt || sessionInfo.completionDelivery || !onFinalizing) return;
    bytes ??= await databaseBytes(join(root, 'work')).catch(() => 'unknown');
    const now = Date.now();
    const elapsed = now - start;
    const result = 'Task exited' + (Number.isInteger(observed.exitCode) ? ' with code ' + observed.exitCode : '') + (observed.endedAt ? ' at ' + observed.endedAt : '');
    const links = [sessionInfo.resolvedIssueUrl, sessionInfo.resolvedPullRequestUrl].filter(Boolean);
    const progress = 'Merging codex data... ' + bytes + ' bytes · ' + Math.floor(elapsed / 1000) + 's elapsed · lock wait ' + Math.floor((observed.waitMs ?? elapsed) / 1000) + 's · last progress ' + new Date(start + (observed.waitMs ?? 0)).toISOString();
    try {
      await onFinalizing([result, progress, !removed && 'Container retained pending history merge and cleanup decision.', ...links, retry].filter(Boolean).join('\n'));
      observed.finalizationNotice = true;
      await persist?.();
    } catch {
      logEvent?.('session_finalization_edit_failed', identity);
    }
  };
  const acquired = async () => {
    if (observed && observed.database === 'waiting') {
      observed.database = 'finalizing';
      observed.waitMs = Date.now() - observed.waitStartedAt;
      await persist?.();
    }
  };
  async function withProgress(operation) {
    let pending;
    const timer = setInterval(() => {
      pending ??= update().finally(() => {
        pending = null;
      });
    }, 30000);
    timer.unref();
    try {
      return await operation();
    } finally {
      clearInterval(timer);
      await pending;
    }
  }
  if ((launchUnobserved && state !== 'removed') || !['created', 'exited', 'dead', 'removed'].includes(state)) return false;
  if (!sessionInfo?.privateCodex) await writeEvidence(root, '.finalizing', { sessionId: action.containerName, execution: sessionInfo?.executionUuid });
  const owner = state === 'removed' ? undefined : { name: action.containerName, containerId: sessionInfo?.observedContainerId || statusResult?.processIds?.containerId, execution: sessionInfo?.executionUuid, state };
  const blocked = async () => (runner.forkUnused && !(await runner.forkUnused(basename(root), undefined, owner))) || (await writerMayBeAlive(action.containerName, runner));
  if (await blocked()) return false;
  const previous = await readSettlement(root);
  if (!(await settlementDue(root, previous))) return false;
  if (!observed?.finalizationNotice) {
    await update();
    if (await blocked()) return false;
  }
  // Merge for a potential recovery. Recheck the delta after removal, since
  // a kept container may have been started again during notification.
  if (observed) {
    observed.database = 'waiting';
    observed.waitStartedAt = Date.now();
    delete observed.waitMs;
    await persist?.();
  }
  const verifyWriter = async () => {
    await acquired();
    return writer === (await writerGeneration(root)) && (await inspect()) === state && !(await blocked());
  };
  const merged = await withProgress(() => finishCodexTask({ ...options, retain: true, verifyWriter }));
  const receipt = await readSettlement(root);
  const ready = merged && receipt?.status === 'retained' && receipt.writer === writer && receipt.owner === action.containerName && (await verifyWriter());
  if (observed) {
    const removing = ready && (action.shouldRemove || action.containerRemoved);
    if (removing) observed.historyRemoval = { dev, ino, writer };
    else if (ready) delete observed.historyRemoval;
    observed.database = removing ? 'finalizing' : ready ? 'settled' : receipt?.status === 'quarantined' ? 'quarantined' : 'unconfirmed';
    if (!ready) logEvent?.('session_history_blocked', { ...identity, cause: receipt?.cause, retryAt: receipt?.retryAt });
    await persist?.();
  }
  if (!ready) {
    await update('Settlement pending. ' + (receipt?.retryAt ? 'Retry after ' + new Date(receipt.retryAt).toISOString() + '. ' : '') + 'Inspect with hive-manager sqlite-reconcile --dry-run ' + action.containerName);
    delete action.removeCodexFork;
    delete action.deferCodexFork;
  }
  if (ready && !action.shouldRemove && !action.containerRemoved) {
    // The retained receipt keeps this fork discoverable for a later removal.
    // Only an outstanding removal should block unrelated launches.
    delete action.deferCodexFork;
    delete action.removeCodexFork;
    await unlink(join(root, '.await-removal')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await unlink(join(root, '.finalizing'));
  }
  if (ready && action.removeCodexFork) action.reportPending = () => update('Final removal or import unconfirmed. Check hive-manager sqlite-reconcile --dry-run ' + basename(root));
  return ready;
}
