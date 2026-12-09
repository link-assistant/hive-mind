import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify, parseArgs } from 'node:util';
import { collectTaskEvidence, groupTaskFailures, groupTaskFailuresBySignature, inspectTasks, inspectTaskWindow } from '../index.mjs';
import { attemptEvidence, failureKind, isFailedAttempt, latestAttempt, selectTask, taskAttempts, taskBackend, timestamp, validateReportLimit, validateTaskUuid, withSessionContext } from './lib/inspection.mjs';
import { incidentKey, postIncident, publicationUrl } from './lib/incident-publication.mjs';
import { routedIssue, validateHostSignature, validateIncidentRoutes } from './lib/incident-routes.mjs';
import { findReport, readIssue, reconcileReport } from './lib/issue-history.mjs';
import { createSessionStore, resolveBotStateDir } from '../../session-store.lib.mjs';
import { withStateLock } from '../../state-lock.lib.mjs';
import { sanitizeForPublication } from '../../token-sanitization.lib.mjs';

export { latestAttempt, taskAttempts } from './lib/inspection.mjs';

const execFileAsync = promisify(execFile);
const usage = `Usage: hive-manager tasks report [--limit NUMBER] [--group [--by-signature]]
       hive-manager tasks report --collect UUID [--attempt NUMBER]
       hive-manager tasks report --window UUID [--attempt NUMBER]
       hive-manager tasks report --incident UUID [--attempt NUMBER] [--host-signature NAME] [--destination OWNER/REPO [--follow-up ISSUE | --routes FILE] [--publish SHA256]]
       hive-manager tasks report --incident UUID --destination OWNER/REPO --reconcile [--attempt NUMBER] [--legacy-ledger FILE] [--follow-up ISSUE | --routes FILE] [--installed-version VERSION]
Summarize tracked tasks and recent failures without command lines or logs.
Use --group to count repeat failures by backend and exit evidence across recorded attempts.
Add --by-signature to distinguish known causes using bounded attempt logs.
Use --collect to find retry loops and suspicious exits in a bounded excerpt of one task attempt's log.
An incident preview describes one failure. Approve its digest to open an issue or comment on an existing issue.
Use --routes to select a follow-up from a JSON file keyed by the failure group.
Use --reconcile to check past reports and review closed issues without publishing.
`;

function requestedAttempt(value) {
  const attempt = value === undefined ? undefined : Number(value);
  if (attempt !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(attempt) || attempt < 1)) throw new Error('Use a positive attempt number.');
  return attempt;
}

const hiveMindCommands = new Set(['hive', 'solve', 'task', 'fix', 'review']);
const aiTools = new Set(['claude', 'codex', 'opencode', 'agent', 'qwen', 'gemini', 'antigravity']);
const stoppedAttempt = 'The selected attempt was stopped by an operator, so it is not a failure to report.';

function formatBytes(bytes) {
  const units = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${bytes} bytes` : `${value.toFixed(1)} ${units[unit]}`;
}

const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/**
 * Name the Hive Mind command and AI tool without quoting the command line,
 * which can hold private URLs and options. Only known names are reported.
 */
function commandContext(task, attempt, childExit) {
  const words = typeof attempt.command === 'string' ? attempt.command.trim().split(/\s+/) : [];
  const recorded = words[0]?.split('/').pop();
  const command = hiveMindCommands.has(task.session?.command) ? task.session.command : hiveMindCommands.has(recorded) ? recorded : undefined;
  const option = words.findIndex(word => word === '--tool');
  const named = option >= 0 ? words[option + 1] : words.find(word => word.startsWith('--tool='))?.slice('--tool='.length);
  const tool = [task.session?.tool, named, childExit?.tool].find(name => aiTools.has(name));
  return [command && `command \`${command}\``, tool && `tool \`${tool}\``].filter(Boolean).join(', ');
}

/** Diagnostic lines for the incident body (#4261). Each appears only when recorded. */
function incidentDetails(task, attempt, evidence) {
  const lines = [];
  const context = commandContext(task, attempt, evidence.childExit);
  if (context) lines.push(`Ran ${context}`);
  if (typeof attempt.exitReason === 'string' && attempt.exitReason.trim()) lines.push(`Exit reason: ${attempt.exitReason.replace(/\s+/g, ' ').trim().slice(0, 300)}`);
  if (evidence.childExit) {
    const { tool, exitCode, signal } = evidence.childExit;
    lines.push(`Child \`${tool}\` exited with code ${exitCode}${signal ? ` (${signal})` : ''}, reported as exit ${attempt.exitCode}`);
  }
  const memory = attempt.cgroupMemory ?? {};
  const cgroup = [count(memory.limitBytes) !== undefined && `limit ${formatBytes(memory.limitBytes)}`, count(memory.peakBytes) !== undefined && `peak ${formatBytes(memory.peakBytes)}`, count(memory.oomEvents) !== undefined && `OOM events ${memory.oomEvents}`, count(memory.oomKills) !== undefined && `OOM kills ${memory.oomKills}`].filter(Boolean);
  if (cgroup.length) lines.push(`cgroup memory: ${cgroup.join(', ')}`);
  const exitEvidence = attempt.exitEvidence ?? attempt.options?.exitEvidence ?? {};
  const flags = [typeof exitEvidence.daemonRestart === 'boolean' && `Docker daemon restart ${exitEvidence.daemonRestart ? 'yes' : 'no'}`, typeof exitEvidence.mainOom === 'boolean' && `main process OOM ${exitEvidence.mainOom ? 'yes' : 'no'}`].filter(Boolean);
  if (flags.length) lines.push(`Exit evidence: ${flags.join(', ')}`);
  if (evidence.available) lines.push(`Log evidence: ${evidence.turns} turns, ${evidence.retries} retries, ${evidence.reconnects} reconnects${evidence.bounded ? ' (log tail only)' : ''}`);
  const previous = task.session?.previousExecutionUuids ?? [];
  if (previous.length) lines.push(`Previous executions ${previous.map(id => `\`${id}\``).join(', ')}`);
  return lines.map(line => `\n- ${line}`).join('');
}

async function incidentPreview(task, requestedAttempt, destination, explicitFollowUp, routes, hostSignature) {
  const attempts = taskAttempts(task);
  const attempt = attempts.get(requestedAttempt ?? latestAttempt(task));
  if (!attempt || attempt.status !== 'executed' || !Number.isSafeInteger(attempt.number) || attempt.number < 1 || !Number.isSafeInteger(attempt.exitCode) || attempt.exitCode <= 0) throw new Error('The selected attempt has no confirmed failed exit.');
  if (!isFailedAttempt(attempt)) throw new Error(stoppedAttempt);
  const backend = taskBackend(task);
  validateHostSignature(hostSignature, backend, attempt.exitCode);
  const evidence = await attemptEvidence(task, attempts, attempt);
  if (evidence.stoppedByUser) throw new Error(stoppedAttempt);
  const followUp = routes === undefined ? explicitFollowUp : routedIssue(validateIncidentRoutes(JSON.parse(await readFile(routes, 'utf8'))), backend, attempt, hostSignature ?? evidence.signature);
  const title = await sanitizeForPublication(`[hive-manager] Task failure ${task.uuid} (attempt ${attempt.number})`);
  const marker = `<!-- hive-manager-task: ${task.uuid}/${attempt.number} -->`;
  const body = await sanitizeForPublication(`${marker}
## Task failure

- Execution \`${task.uuid}\`
- Attempt ${attempt.number}
- Backend \`${backend}\`
- Exit code ${attempt.exitCode}
- ${failureKind(attempt)}${evidence.signature ? `\n- Log signature \`${evidence.signature}\`` : ''}${hostSignature ? `\n- Reviewed host journal correlation \`${hostSignature}\`` : ''}${incidentDetails(task, attempt, evidence)}
- Started ${timestamp(attempt.startedAt)}
- Finished ${timestamp(attempt.endTime ?? attempt.finishedAt)}

Generated from start-command's execution record by Hive Mind Manager.
`);
  const digest = createHash('sha256').update(JSON.stringify({ destination, followUp, title, body })).digest('hex');
  return { destination, followUp, title, body, marker, digest, id: task.uuid, attempt: attempt.number };
}

async function requireOpenIssue(destination, followUp) {
  const issue = await readIssue(destination, followUp);
  if (issue.state !== 'open') throw new Error('Follow-up requires an open GitHub issue in the destination repository.');
}

async function publishIncident({ destination, followUp, title, body, marker, id, attempt }) {
  const key = incidentKey(destination, marker, followUp);
  const state = resolve(resolveBotStateDir(), `incident-${key}.json`);
  return withStateLock(
    `hive-manager-incident-${key}`,
    async () => {
      const previous = await readFile(state, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      const knownIssue = followUp === undefined ? undefined : await readIssue(destination, followUp);
      const duplicate = await findReport({ destination, id, attempt, followUp, knownIssue, publishTitle: title });
      if (duplicate) return duplicate.url;
      if (previous) {
        const { url } = JSON.parse(previous);
        if (publicationUrl(destination, followUp, url)) return url;
        throw new Error('A previous publication did not return a confirmed URL. Check the destination for the incident before removing its local pending record.');
      }

      const [approvedTitle, approvedBody] = await Promise.all([sanitizeForPublication(title), sanitizeForPublication(body)]);
      if (approvedTitle !== title || approvedBody !== body) throw new Error('The incident text changed during publication sanitization. Review a fresh preview.');
      if (followUp !== undefined) await requireOpenIssue(destination, followUp);
      await writeFile(state, '{"pending":true}\n', { mode: 0o600, flag: 'wx' });
      try {
        const url = await postIncident({ destination, followUp, title: approvedTitle, body: approvedBody });
        await writeFile(state, `${JSON.stringify({ url })}\n`, { mode: 0o600 });
        return url;
      } catch {
        throw new Error(`Incident publication could not be confirmed. Check ${destination} before removing the pending record ${state}.`);
      }
    },
    { timeoutMs: 5000, staleMs: 60 * 60 * 1000 }
  );
}

export async function listTrackedTasks(timeout = 120_000) {
  try {
    const { stdout } = await execFileAsync('$', ['--list', '--output-format', 'json'], { timeout, maxBuffer: 32 * 1024 * 1024 });
    const { executions } = JSON.parse(stdout);
    if (!Array.isArray(executions)) throw new Error();
    return executions;
  } catch {
    throw new Error('Could not load start-command task records. Check that $ is installed and that tasks list succeeds.');
  }
}

/**
 * Task records with Hive Mind's session facts (#4261). start-command clears
 * `stopRequestedAt` when a task resumes and does not know the Telegram command,
 * so sessions.json adds the operator stop, command, tool and recovery chain.
 * The snapshot is optional: without it, reports use the records alone.
 */
async function reportedTasks() {
  const tasks = await listTrackedTasks();
  const sessions = await Promise.resolve()
    .then(() => createSessionStore().load())
    .catch(() => []);
  return withSessionContext(tasks, sessions);
}

async function report() {
  const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' }, limit: { type: 'string', default: '25' }, group: { type: 'boolean' }, 'by-signature': { type: 'boolean' }, window: { type: 'string' }, collect: { type: 'string' }, incident: { type: 'string' }, attempt: { type: 'string' }, 'host-signature': { type: 'string' }, destination: { type: 'string' }, 'follow-up': { type: 'string' }, routes: { type: 'string' }, publish: { type: 'string' }, reconcile: { type: 'boolean' }, 'legacy-ledger': { type: 'string' }, 'installed-version': { type: 'string' } } });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  if (values['by-signature'] && !values.group) throw new Error('Use --by-signature with --group.');
  const hasPublicationOptions = [values.destination, values.publish, values['follow-up'], values.routes, values['host-signature'], values.reconcile, values['legacy-ledger'], values['installed-version']].some(value => value !== undefined);
  if (values.collect !== undefined) {
    if (values.group || values.window !== undefined || values.incident !== undefined || hasPublicationOptions) throw new Error('Collect evidence for one task separately from the other report modes.');
    validateTaskUuid(values.collect);
    const tasks = await reportedTasks();
    const result = await collectTaskEvidence(tasks, { uuid: values.collect, attempt: requestedAttempt(values.attempt) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (values.window !== undefined) {
    if (values.group || values.incident !== undefined || hasPublicationOptions) throw new Error('Select the task window separately from grouping and incident publication.');
    const attempt = requestedAttempt(values.attempt);
    validateTaskUuid(values.window);
    const { startedAt, finishedAt } = inspectTaskWindow(await reportedTasks(), { uuid: values.window, attempt });
    process.stdout.write(`${startedAt}\t${finishedAt ?? 'now'}\n`);
    return;
  }
  if (values.incident !== undefined) {
    if (values.group) throw new Error('Select either --group or --incident.');
    const destination = values.destination?.toLowerCase() ?? null;
    const explicitFollowUp = values['follow-up'] === undefined ? undefined : Number(values['follow-up']);
    const attempt = requestedAttempt(values.attempt);
    const expectedDigest = values.publish?.replace(/^sha256:/, '');
    if ((destination !== null && !/^[a-z\d][a-z\d-]*\/[a-z\d_-][a-z\d_.-]*$/.test(destination)) || (expectedDigest !== undefined && (!destination || !/^[a-f\d]{64}$/.test(expectedDigest)))) throw new Error('Publishing requires a GitHub destination and the approved preview digest.');
    if (explicitFollowUp !== undefined && (!destination || !/^\d+$/.test(values['follow-up']) || !Number.isSafeInteger(explicitFollowUp) || explicitFollowUp < 1)) throw new Error('Specify a GitHub destination and a positive issue number for follow-up.');
    if (values.routes !== undefined && (!destination || explicitFollowUp !== undefined)) throw new Error('Incident routes require a GitHub destination and replace --follow-up.');
    if (values.reconcile && (!destination || expectedDigest !== undefined)) throw new Error('--reconcile requires a destination and is read-only.');
    if (!values.reconcile && (values['legacy-ledger'] !== undefined || values['installed-version'] !== undefined)) throw new Error('Use --legacy-ledger and --installed-version with --reconcile.');
    const installedVersion = values['installed-version']?.replace(/^v/, '');
    if (installedVersion !== undefined && !/^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i.test(installedVersion)) throw new Error('Specify the installed Hive Mind release version.');
    validateTaskUuid(values.incident);
    const task = selectTask(await reportedTasks(), values.incident);
    const preview = await incidentPreview(task, attempt, destination, explicitFollowUp, values.routes, values['host-signature']);
    if (values.reconcile) {
      const { followUp, title, body } = preview;
      const version = installedVersion ?? JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')).version;
      const reconciliation = await reconcileReport(preview, values['legacy-ledger'], version);
      process.stdout.write(`${JSON.stringify({ destination, followUp, title, body, reconciliation }, null, 2)}\n`);
    } else if (!values.publish) {
      if (preview.followUp !== undefined) await requireOpenIssue(destination, preview.followUp);
      const { followUp, title, body, digest } = preview;
      process.stdout.write(`${JSON.stringify({ destination, followUp, title, body, digest: `sha256:${digest}` }, null, 2)}\n`);
    } else {
      if (preview.digest !== expectedDigest) throw new Error('The incident or destination changed since review.');
      process.stdout.write(`${await publishIncident(preview)}\n`);
    }
    return;
  }
  if (values.attempt !== undefined || hasPublicationOptions) throw new Error('The attempt and publication options require --incident UUID.');
  const limit = /^\d+$/.test(values.limit) ? Number(values.limit) : NaN;
  validateReportLimit(limit);
  const tasks = await reportedTasks();
  const result = values['by-signature'] ? await groupTaskFailuresBySignature(tasks, { limit }) : values.group ? groupTaskFailures(tasks, { limit }) : inspectTasks(tasks, { limit });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await report();
  } catch (error) {
    process.stderr.write(`hive-manager: ${error.message}\n`);
    process.exitCode = 1;
  }
}
