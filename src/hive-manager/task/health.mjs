import { settlementHealth } from '../../codex-state/settlement.mjs';
import { startupFromJournal, startupEvidence } from '../../lib/cli/tasks/launch-failure.mjs';
import { readProbeHealth } from './lib/probe-health.mjs';
import { launchRetryReason } from '../../lib/queue/launch-retry.mjs';
import { recoveryVolumes } from '../../lib/docker/recovery-volumes.mjs';
import { auditAttempts } from './lib/incident-audit.mjs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createBotStateStore } from '../../lib/telegram/state/state-store.mjs';
import { readExecutionStore } from './lib/read-execution-store.mjs';
import { inspectQuotaWaits, requestQuotaRecheck } from '../../codex-state/limit-recovery.mjs';
import { intakeHealth } from '../../lib/telegram/state/intake.mjs';
import { resolveBotStateDir, readLaunchFailedEvents } from '../../lib/sessions/store.mjs';

export function joinHistory(rows, history) {
  // An audit can include the entire retained journal, including repeated attempts.
  const byExecution = Map.groupBy(rows, row => row.execution);
  for (const event of history) {
    const candidates = byExecution.get(event.executionUuid) || [];
    const existing = event.executionUuid && candidates.find(t => !t.session || t.session === event.sessionName);
    const entry = { status: event.status, exitCode: event.exitCode, at: event.ts, cleanup: event.cleanup, cleanupAt: event.cleanupAt, queueItemId: event.queueItemId, launchAttempt: event.launchAttempt, ...startupFromJournal(event) };
    if (existing) (existing.history ??= []).push(entry);
    else {
      const row = { session: event.sessionName, execution: event.executionUuid, ...entry, source: 'journal', history: [entry] };
      rows.push(row);
      candidates.push(row);
      byExecution.set(event.executionUuid, candidates);
    }
  }
  return rows;
}
// A session name alone can also match a replaced or finished execution.
// Require fresh, consistent evidence from the bot, launcher and Docker.
export function canRecheckQuota(rows, session, quota) {
  const matches = rows.filter(row => row.session === session && row.id);
  if (matches.length !== 1 || !quota.pending?.includes(session)) return false;
  const [row] = matches;
  return Boolean(row.execution && row.executionStatus === 'executing' && row.exitCode == null && !row.stale && !row.stop && row.status === 'running' && row.container === 'running' && row.tool === 'codex' && row.provider === 'codex' && ['waiting-limits', 'verifying'].includes(row.phase));
}

export async function taskHealth({ identifier, recheck, audit } = {}) {
  const snapshot = await createBotStateStore({ log: () => {} }).read();
  const { tasks, instance, intake } = snapshot.state;
  const age = time => (Number.isFinite(Date.parse(time)) ? Date.now() - Date.parse(time) : null);
  const probes = readProbeHealth(instance);
  const heartbeatAge = age(instance.heartbeatAt);
  const heartbeatMs = Number(instance.heartbeatMs || 60000);
  const stale = Boolean(instance.stoppedAt) || !Number.isFinite(heartbeatMs) || heartbeatMs <= 0 || heartbeatAge === null || heartbeatAge < 0 || heartbeatAge > 2 * heartbeatMs;
  const quota = await inspectQuotaWaits().catch(() => ({ error: 'unreadable' }));
  let executionStore = 'available';
  const records = await readExecutionStore().catch(error => {
    executionStore = error.code === 'ENOENT' ? 'missing' : 'unreadable';
    return null;
  });
  const docker = await promisify(execFile)('docker', ['ps', '-a', '--format', '{{.Names}} {{.State}}'], { timeout: 5000 })
    .then(
      ({ stdout }) =>
        new Map(
          stdout
            .trim()
            .split('\n')
            .map(line => line.split(' '))
        )
    )
    .catch(() => null);
  const rows = Object.entries(tasks).map(([id, task]) => ({
    id,
    session: task.sessionName,
    execution: task.executionUuid,
    queueItemId: task.queueItemId,
    launchAttempt: task.launchAttempt,
    startup: startupEvidence(task.startup),
    status: task.status,
    phase: task.phase,
    phaseAgeMs: age(task.phaseAt),
    reason: launchRetryReason(task) ?? task.phaseReason,
    provider: task.provider,
    lastSuccessfulProbe: task.lastSuccessfulProbe,
    timezone: task.timezone,
    outstanding: task.outstanding,
    remaining: task.remaining,
    merged: task.merged,
    total: task.total,
    deadline: task.deadline,
    waitSince: task.waitSince,
    resetEstimate: task.resetAt,
    nextCheck: task.nextCheck,
    ageMs: age(task.createdAt || task.startedAt),
    stop: !!task.stopPending,
    tracked: task.messageId != null,
    tool: task.tool,
    command: task.command?.split(/\s+/)[0],
    retries: task.launchHistory?.length,
    nextAttempt: task.nextAttemptAt,
    recovery: task.recoveryAttempts,
    memoryBytes: task.memoryBytes,
    capacityBytes: task.capacityBytes,
    memoryPolicy: task.memoryPolicy,
    telegramDeliveredAt: task.deliveredAt,
    recoveryVolumes: task.recoveryVolumes,
    recoveryMemory: task.recoveryMemory,
    githubDelivery: task.githubDelivery,
    lastExecutionAgeMs: age(task.lastExecutionAt),
    container: task.isolation === 'docker' && task.sessionName ? (docker ? docker.get(task.sessionName) || 'absent' : 'unknown') : undefined,
    preview: task.source === 'queue' ? (['queued', 'waiting', 'waiting-for-tasks'].includes(task.status) && task.url && Array.isArray(task.args) ? 'restore candidate' : 'reconcile first') : undefined,
  }));
  const journal = {};
  const history = await readLaunchFailedEvents({ coverage: journal, includeCompleted: Boolean(audit), limit: audit ? Infinity : 100 });
  for (const record of records || []) {
    const row = rows.find(t => t.execution === record.uuid);
    const fields = { execution: record.uuid, executionStatus: record.status, exitCode: record.exitCode };
    if (row) {
      const session = record.options?.sessionName || record.sessionName;
      if (row.executionStatus !== undefined || (session && session !== row.session)) row.stale = true;
      Object.assign(row, fields);
    } else rows.push({ ...fields, session: record.options?.sessionName, source: 'execution' });
  }
  joinHistory(rows, history);
  for (const row of rows) {
    if (row.status === 'running' && (stale || ['absent', 'exited', 'dead'].includes(row.container) || Number.isInteger(row.exitCode))) row.stale = true;
  }
  if (identifier) {
    const matches = rows.filter(t => [t.id, t.session, t.execution].includes(identifier));
    if (!matches.length) throw new Error('No matching retained task evidence');
    return matches;
  }
  if (recheck) {
    if (stale || !canRecheckQuota(rows, recheck, quota)) throw new Error('No confirmed live quota wait eligible for recheck');
    return { requested: await requestQuotaRecheck(recheck) };
  }
  const queued = rows.filter(row => row.preview);
  const settlement = await settlementHealth(undefined, new Set(rows.filter(row => row.execution && !row.stale && ['running', 'paused', 'restarting'].includes(row.container)).map(row => row.session)));
  const volumes = await recoveryVolumes();
  const receipts = intakeHealth(resolveBotStateDir());
  const report = audit && (await auditAttempts(records, undefined, executionStore, history));
  return {
    ...(audit && { audit: report }),
    journal,
    volumes,
    settlement,
    receipts,
    source: snapshot.source,
    consistent: snapshot.consistent,
    coverageErrors: snapshot.errors.length,
    intake: intake.state,
    heartbeatAgeMs: age(instance.heartbeatAt),
    degraded: settlement.degraded || !snapshot.consistent || report?.coverage.incomplete || ['missing', 'unreadable'].includes(journal.state) || Boolean(journal.malformed) || rows.some(row => row.stale) || probes?.resources?.some(r => r.code) || volumes.some(v => v.reason) || Boolean(receipts.accounts?.pending || receipts.accounts?.streams.some(row => row.fault || row.ageMs > 120000) || receipts.events?.acknowledgements.some(row => row.state === 'escalated') || receipts.events?.pending || receipts.events?.unconfirmed || receipts.events?.outbound.length || receipts.polls?.some(poll => poll.at == null || poll.disconnected != null || poll.ageMs > 120000) || receipts.results?.length || receipts.pending || receipts.gaps?.length || receipts.outgoing || receipts.uncertain || receipts.coverage) || stale || !probes || probes.degraded || !docker || !records,
    probes,
    quota,
    queued: queued.length,
    oldestWaitMs: queued.reduce((n, row) => Math.max(n, row.ageMs || 0), 0),
    rows,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { audit: { type: 'boolean' }, help: { type: 'boolean' }, recheck: { type: 'string' } } });
    if (values.help) console.log('Usage: hive-manager tasks health [--audit] [--recheck SESSION_UUID]');
    else console.log(JSON.stringify(await taskHealth(values), null, 2));
  } catch (error) {
    console.error('Task health unavailable:', error.message);
    process.exitCode = 1;
  }
}
