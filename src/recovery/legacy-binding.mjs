import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readExecutionStore } from '../hive-manager/task/lib/read-execution-store.mjs';
import { attemptKey } from '../lib/sessions/terminal-ledger.mjs';
import { readRecord, writeEvidence } from './evidence-file.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uncertain = () => new Error('Cannot bind legacy Docker identity. Inspect tasks status, launcher attempts, workspace and stop requests before retrying.');
const file = (name, info) => digest(attemptKey(name, info)) + '.json';

export async function boundReceipt(root, info, receipt) {
  if (!receipt.binding || !receipt.sessionName) return false;
  const binding = await readRecord(join(root, 'bindings', file(receipt.sessionName, info))).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return Boolean(binding && binding.containerId === receipt.containerId && binding.started === receipt.started && binding.execution === info.executionUuid && receipt.binding === digest(binding));
}

// The bot owns sessions.json. A manager can pin an older writer's omitted
// identity without racing that writer or replacing any Telegram metadata.
export async function bindLegacy(root, entry, observed, { preview, explicit, replacement = [] }) {
  const { sessionName, sessionInfo: info } = entry;
  const { execution, containerId, name, started, finished, exitCode, session } = observed;
  const records = (await readExecutionStore()).filter(row => row.uuid === execution || row.options?.containerId === containerId || row.options?.sessionName === name);
  const [record] = records;
  if (records.length !== 1 || record.uuid !== execution || session !== name || !Number.isInteger(exitCode) || record.exitCode !== exitCode || (info.completionExitCode != null && info.completionExitCode !== exitCode)) throw uncertain();
  const options = record.options;
  if (record.status !== 'executed' || record.paused || options?.isolated !== 'docker' || options.isolationMode !== 'detached' || options.launchPending || (!explicit && options.stopRequestedAt) || options.containerId !== containerId || options.sessionName !== name) throw uncertain();
  const { taskAttempts, latestAttempt } = await import('../hive-manager/task/lib/inspection.mjs');
  const number = latestAttempt(record);
  const attempts = taskAttempts(record);
  const start = Date.parse(record.attempt?.startedAt ?? options.resumedAt ?? record.startTime);
  const end = Date.parse(record.endTime);
  if (!(attempts.size === number && new Date(info.startTime).getTime() <= Date.parse(started) && start <= Date.parse(started) && Date.parse(started) <= Date.parse(finished) && Date.parse(finished) <= end)) throw uncertain();
  for (const [index, prior] of attempts) if (index < number && !(Date.parse(prior.finishedAt ?? prior.endedAt ?? prior.endTime) <= start)) throw uncertain();
  const args = [...(info.args || []), ...replacement];
  const workspaces = args.flatMap((arg, i) => (arg === '--working-directory' ? [args[i + 1]] : arg.startsWith('--working-directory=') ? [arg.slice(20)] : []));
  if (info.pauseWorkingDirectory) workspaces.push(info.pauseWorkingDirectory);
  if (info.pauseWorkingDirectory && replacement.length && !replacement.some((arg, i) => (arg === '--working-directory' && replacement[i + 1] === info.pauseWorkingDirectory) || arg === '--working-directory=' + info.pauseWorkingDirectory)) throw uncertain();
  if (new Set(workspaces).size > 1 || workspaces.some(path => !path?.startsWith('/') || path.split('/').includes('..'))) throw uncertain();
  const binding = { execution, containerId, name, started, finished, exitCode, number, start, end, context: digest([record.command, record.attemptHistory, info.url, info.tool, info.args, info.pauseWorkingDirectory]) };
  const dir = join(root, 'bindings'),
    key = file(sessionName, info);
  if (!preview) {
    try {
      await writeEvidence(dir, key, binding, { exclusive: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const persisted = await readRecord(join(dir, key)).catch(error => {
    if (!preview || error.code !== 'ENOENT') throw error;
    return binding;
  });
  if (!persisted || digest(persisted) !== digest(binding)) throw uncertain();
  return { sessionName, binding: digest(binding) };
}
