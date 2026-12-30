import { normalizeLauncherEvidence } from '../../lib/runtime/child-exit.mjs';
import { recordSession, linkedTaskList } from './lib/session-evidence.mjs';
import { diagnoseFailure } from '../../lib/runtime/errors/diagnosis.mjs';
import { mergeLaunchFailures } from './lib/launch-failures.mjs';
import { persistenceWarning } from '../../lib/cli/tasks/launch-failure.mjs';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { quoteLinoScalar } from '../../lib/telegram/state/state-lino.mjs';
import { readLaunchFailedEvents, resolveBotStateDir } from '../../lib/sessions/store.mjs';

const execFileAsync = promisify(execFile);

async function loadList(args, timeout = 120_000) {
  const { stdout } = await execFileAsync('$', ['--list', ...args], { timeout, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

async function launchFailedTasks(records, { sessionStoreDir, fsImpl, onTracked } = {}) {
  // Older persistence failures still explain executions in the full store.
  const events = await readLaunchFailedEvents({
    dir: sessionStoreDir,
    fsImpl,
    limit: Infinity,
    onTracked: (info, name) => {
      recordSession(records, info);
      onTracked?.(info, name);
    },
  });
  // A deferred delivery can be confirmed after removal. Its journal is
  // evidence only and must never add an execution or replace its exit.
  await readLaunchFailedEvents({ dir: resolve(sessionStoreDir ?? resolveBotStateDir(), 'deliveries'), fsImpl, limit: 0, onTracked: info => recordSession(records, info, true) });
  return events
    .filter((event, index) => index >= events.length - 100 || event.executionUuid || persistenceWarning(event.reason))
    .map(event => ({
      uuid: event.executionUuid || event.sessionName,
      session: event.sessionName,
      ...(event.startup && { startup: event.startup }),
      status: event.status,
      exitCode: event.exitCode,
      ...(event.cleanup && { cleanup: event.cleanup, cleanupAt: event.cleanupAt }),
      exitReason: event.reason ?? 'launch-failed',
      startTime: event.startTime ?? event.ts ?? null,
      endTime: event.ts ?? null,
      options: { isolated: event.isolationBackend ?? 'docker', tool: event.tool ?? null },
      url: event.url ?? null,
    }));
}

function appendJsonFailures(output, failures, records) {
  const data = JSON.parse(output);
  if (!Array.isArray(data?.executions) || (data.count !== undefined && data.count !== data.executions.length)) throw new Error('Incomplete start-command task list');
  const existing = new Map();
  const ids = new Set();
  for (const row of data.executions) {
    if (typeof row?.uuid !== 'string' || !/^[\w][\w.-]*$/.test(row.uuid) || ids.has(row.uuid.toLowerCase())) throw new Error('Invalid or duplicate start-command task identity');
    ids.add(row.uuid.toLowerCase());
    existing.set(row.uuid, row);
  }
  for (const record of failures) {
    const match = existing.get(record.uuid);
    if (record.status === 'launch-failed') data.executions.push(record);
    else if (match) {
      if (record.cleanup) Object.assign(match, { cleanup: record.cleanup, cleanupAt: record.cleanupAt });
    } else {
      data.executions.push(record);
      existing.set(record.uuid, record);
    }
  }
  const executions = mergeLaunchFailures(data.executions).map(row => {
    const record = normalizeLauncherEvidence(row);
    if (Array.isArray(record.attemptHistory)) record.attemptHistory = record.attemptHistory.map(normalizeLauncherEvidence);
    return record;
  });
  for (const row of executions) Object.assign(row, records.get(row.uuid));
  return { ...data, executions, count: executions.length };
}

export async function listTrackedTasks(timeout, options) {
  try {
    const records = new Map();
    const [output, failures] = await Promise.all([loadList(['--output-format', 'json'], timeout), launchFailedTasks(records, options)]);
    return appendJsonFailures(output, failures, records).executions;
  } catch (cause) {
    throw new Error('Could not load start-command task records. ' + diagnoseFailure('Task list', cause).message, { cause });
  }
}

const oneLine = value => String(value).replace(/\s+/gu, ' ').trim();

function appendTextFailures(output, failures) {
  const seen = new Set(Array.from(output.matchAll(/^(?:UUID|Session(?: Name)?| {2}sessionName):[ \t]+(\S+)$/gmu), match => match[1]));
  const rows = failures.filter(task => !seen.has(task.uuid) && !seen.has(persistenceWarning(task.exitReason)?.uuid));
  if (rows.length === 0) return output;
  const header = output.trimEnd().replace(/^Count: (\d+)$/mu, (_, count) => `Count: ${Number(count) + rows.length}`);
  const sections = rows.map(task => `Execution Status\n${'='.repeat(50)}\nUUID:              ${oneLine(task.uuid)}\nStatus:            ${task.status}\nExit Reason:       ${oneLine(task.exitReason)}\nStart Time:        ${task.startTime ?? 'N/A'}\nEnd Time:          ${task.endTime ?? 'N/A'}`);
  return `${header}\n\n${sections.join('\n\n')}\n`;
}

function appendLinoFailures(output, failures) {
  const seen = new Set(Array.from(output.matchAll(/^ {4}(\S+)$|^ {6,8}(?:session|sessionName) "?([^"\s]+)"?$/gmu), match => match[1] ?? match[2]));
  const rows = failures.filter(task => !seen.has(task.uuid) && !seen.has(persistenceWarning(task.exitReason)?.uuid));
  if (rows.length === 0) return output;
  const header = output
    .trimEnd()
    .replace(/^ {2}count (\d+)$/mu, (_, count) => `  count ${Number(count) + rows.length}`)
    .replace(/^ {2}records \(\)$/mu, '  records');
  const scalar = value => quoteLinoScalar(oneLine(value));
  const sections = rows.map(({ options, ...task }) => {
    const fields = Object.entries(task)
      .filter(([, value]) => value != null)
      .map(([name, value]) => `      ${name} ${scalar(value)}`);
    const optionFields = Object.entries(options)
      .filter(([, value]) => value != null)
      .map(([name, value]) => `        ${name} ${scalar(value)}`);
    return [`    ${scalar(task.uuid)}`, ...fields, '      options', ...optionFields].join('\n');
  });
  return `${header}\n${sections.join('\n')}\n`;
}

function compareStartTimes(a, b) {
  return (Date.parse(b) || 0) - (Date.parse(a) || 0);
}

function limitRenderedList(output, limit, { recordStart, timeField, countField, separator }) {
  const [header, ...records] = output.trimEnd().split(recordStart);
  const selected = records.sort((a, b) => compareStartTimes(timeField.exec(a)?.[1], timeField.exec(b)?.[1])).slice(0, limit);
  return `${[header.trimEnd().replace(countField, (_, label) => `${label}${selected.length}`), ...selected.map(record => record.trimEnd())].join(separator)}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = [];
    let limit;
    for (let i = 2; i < process.argv.length; i++) {
      const arg = process.argv[i];
      if (arg !== '--limit' && !arg.startsWith('--limit=')) {
        args.push(arg);
        continue;
      }
      const value = arg === '--limit' ? process.argv[++i] : arg.slice('--limit='.length);
      if (limit !== undefined || !/^\d+$/.test(value ?? '') || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error('Specify --limit once with a positive integer.');
      limit = Number(value);
    }
    const output = await loadList(args);
    const records = new Map();
    const history = await launchFailedTasks(records);
    const failures = args.includes('--running') ? [] : history;
    let result = output;
    const json = args.includes('--output-format=json') || args.some((arg, i) => arg === '--output-format' && args[i + 1] === 'json');
    if (json || failures.length > 0 || limit !== undefined || records.size || output.includes('memory-exhaustion')) {
      if (json || output.trimStart().startsWith('{')) {
        const data = appendJsonFailures(output, failures, records);
        if (limit !== undefined) {
          data.executions.sort((a, b) => compareStartTimes(a.startTime, b.startTime));
          data.executions = data.executions.slice(0, limit);
          data.count = data.executions.length;
        }
        result = `${JSON.stringify(data, null, 2)}\n`;
      } else if (output.startsWith('Executions\n')) result = appendTextFailures(output, failures);
      else if (output.startsWith('executions\n')) result = appendLinoFailures(output, failures);
    }
    if (limit !== undefined && result.startsWith('Executions\n')) {
      result = limitRenderedList(result, limit, { recordStart: /\n\n(?=Execution Status\n=+\nUUID:)/u, timeField: /^Start Time:[ \t]+([^\n]+)/mu, countField: /^(Count: )\d+$/mu, separator: '\n\n' });
    } else if (limit !== undefined && result.startsWith('executions\n')) {
      result = limitRenderedList(result, limit, { recordStart: /\n(?= {4}\S)/u, timeField: /^ {6}startTime "?([^"\n]+)/mu, countField: /^( {2}count )\d+$/mu, separator: '\n' });
    }
    process.stdout.write(linkedTaskList(result, records));
  } catch (error) {
    process.stderr.write(error.stderr || `hive-manager: ${error.message}\n`);
    process.exitCode = Number.isInteger(error.code) ? error.code : 1;
  }
}
