import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { quoteLinoScalar } from '../../bot-state-lino.lib.mjs';
import { readLaunchFailedEvents } from '../../session-store.lib.mjs';

const execFileAsync = promisify(execFile);

async function loadList(args, timeout = 120_000) {
  const { stdout } = await execFileAsync('$', ['--list', ...args], { timeout, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

async function launchFailedTasks({ sessionStoreDir, fsImpl } = {}) {
  const events = await readLaunchFailedEvents({ dir: sessionStoreDir, fsImpl });
  return events.map(event => ({
    uuid: event.sessionName,
    session: event.sessionName,
    status: 'launch-failed',
    exitCode: null,
    exitReason: event.reason ?? 'launch-failed',
    startTime: event.startTime ?? event.ts ?? null,
    endTime: event.ts ?? null,
    options: { isolated: event.isolationBackend ?? 'docker', tool: event.tool ?? null },
    url: event.url ?? null,
  }));
}

function appendJsonFailures(output, failures) {
  const data = JSON.parse(output);
  if (!Array.isArray(data.executions)) throw new Error('Invalid start-command task list');
  const seen = new Set(data.executions.flatMap(task => [task?.uuid, task?.session, task?.sessionName]));
  const executions = [...data.executions, ...failures.filter(task => !seen.has(task.session))];
  return { ...data, executions, count: executions.length };
}

export async function listTrackedTasks(timeout, options) {
  try {
    const [output, failures] = await Promise.all([loadList(['--output-format', 'json'], timeout), launchFailedTasks(options)]);
    return appendJsonFailures(output, failures).executions;
  } catch {
    throw new Error('Could not load start-command task records. Check that $ is installed and that tasks list succeeds.');
  }
}

const oneLine = value => String(value).replace(/\s+/gu, ' ').trim();

function appendTextFailures(output, failures) {
  const seen = new Set(Array.from(output.matchAll(/^(?:UUID|Session(?: Name)?):[ \t]+(\S+)$/gmu), match => match[1]));
  const rows = failures.filter(task => !seen.has(task.uuid));
  if (rows.length === 0) return output;
  const header = output.trimEnd().replace(/^Count: (\d+)$/mu, (_, count) => `Count: ${Number(count) + rows.length}`);
  const sections = rows.map(task => `UUID:              ${oneLine(task.uuid)}\nStatus:            ${task.status}\nExit Reason:       ${oneLine(task.exitReason)}\nStart Time:        ${task.startTime ?? 'N/A'}\nEnd Time:          ${task.endTime ?? 'N/A'}`);
  return `${header}\n\n${sections.join('\n\n')}\n`;
}

function appendLinoFailures(output, failures) {
  const seen = new Set(Array.from(output.matchAll(/^ {4}(\S+)$|^ {6}(?:session|sessionName) (\S+)$/gmu), match => match[1] ?? match[2]));
  const rows = failures.filter(task => !seen.has(task.uuid));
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const output = await loadList(args);
    const failures = args.includes('--running') ? [] : await launchFailedTasks();
    let result = output;
    if (failures.length > 0) {
      if (output.startsWith('{')) result = `${JSON.stringify(appendJsonFailures(output, failures), null, 2)}\n`;
      else if (output.startsWith('Executions\n')) result = appendTextFailures(output, failures);
      else if (output.startsWith('executions\n')) result = appendLinoFailures(output, failures);
    }
    process.stdout.write(result);
  } catch (error) {
    process.stderr.write(error.stderr || `hive-manager: ${error.message}\n`);
    process.exitCode = Number.isInteger(error.code) ? error.code : 1;
  }
}
