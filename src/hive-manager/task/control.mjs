import { execFile } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { sanitizeCredentialText } from '../../lib/logging/sanitize/credential-sanitization-core.mjs';
import { taskLink } from '../../lib/sessions/task-target.mjs';
import { requestLaunchStop, stopGraceSeconds } from '../../lib/sessions/stop-request.mjs';
import { outputTasks, selectTargets, trackedRecords } from './lib/targets.mjs';

const run = promisify(execFile);
const usage = 'Usage: hive-manager tasks status|stop SESSION_OR_EXECUTION_UUID_OR_TASK_URL [--output-format json|text|links-notation] [--force | --stop-timeout SECONDS]\nA repository, issue or PR URL selects all matching tasks. Stop affects live tasks only.';

async function main() {
  const {
    values,
    positionals: [action, target, ...extra],
  } = parseArgs({ allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, force: { type: 'boolean' }, 'stop-timeout': { type: 'string' }, 'output-format': { type: 'string', default: 'text' } } });
  if (values.help) return console.log(usage);
  const format = values['output-format'];
  if (!target || extra.length || !['json', 'links-notation', 'text'].includes(format) || !['stop', 'status'].includes(action) || (values['stop-timeout'] !== undefined && !/^\d+$/.test(values['stop-timeout']))) throw new Error(usage);
  const url = taskLink(target);
  if (!url && !/^[\w.-]+$/.test(target)) throw new Error(usage);
  const grace = values.force ? 0 : stopGraceSeconds(values['stop-timeout']);
  const args = action === 'stop' ? ['--stop-timeout', String(grace)] : ['--output-format', format];
  const options = { timeout: (grace + 5) * 1000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 };
  const matches = selectTargets(await trackedRecords(), target);
  if (!matches.length && !url) {
    // Preserve start-command aliases and records outside the current list.
    const { stdout } = await run('$', ['--' + action, target, ...args], options);
    return process.stdout.write(stdout);
  }
  const selected = matches.filter(task => action === 'status' || ['executing', 'running', 'paused', 'launching', 'starting'].includes(task.status));
  if (action === 'stop' && url && new Set(selected.map(task => task.operation || 'unknown')).size > 1) throw new Error('Multiple operations match. Specify a session or execution UUID.');
  if (!selected.length) throw new Error('No matching ' + (action === 'stop' ? 'live ' : '') + 'tasks.');
  const records = await Promise.all(
    selected.map(async task => {
      const { uuid, sessionId, sessionName, status, launchPending = Boolean(task.options?.launchPending), stopPending = false } = task;
      const result = { uuid, operation: task.operation, sessionId, sessionName, status, launchPending, stopPending: stopPending || Boolean(task.options?.stopRequestedAt && status === 'executing') };
      try {
        if (action === 'status') {
          if (status === 'launching') return result;
          const { stdout } = await run('$', ['--status', uuid, '--output-format', 'json'], options);
          return { ...result, ...JSON.parse(stdout) };
        }
        if (status === 'launching' || launchPending) {
          await requestLaunchStop(sessionId || sessionName || uuid, grace === 0, grace);
          return { ...result, stopPending: true };
        }
        const backend = task.options?.isolated;
        const stopArgs = backend && backend !== 'docker' ? [values.force ? '--terminate' : '--stop', uuid] : ['--stop', uuid, ...args];
        await run('$', stopArgs, options);
        return { ...result, stopPending: true, delivered: true };
      } catch (error) {
        process.exitCode = 1;
        return { ...result, error: sanitizeCredentialText(error.stderr?.trim() || error.message) };
      }
    })
  );
  outputTasks(url ? records : records[0], format);
}
try {
  await main();
} catch (error) {
  process.stderr.write('hive-manager: ' + sanitizeCredentialText(error.message) + '\n');
  process.exitCode = 1;
}
