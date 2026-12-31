import { collectTaskEvidence } from './lib/inspection.mjs';
import { execFile } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { sanitizeCredentialText } from '../../lib/logging/sanitize/credential-sanitization-core.mjs';
import { taskUuidPattern } from '../../lib/cli/tasks/launch-failure.mjs';
import { stopDockerExecution } from '../../lib/docker/isolation/stop.mjs';
import { matchesStopLink, taskLink } from '../../lib/sessions/task-target.mjs';
import { requestLaunchStop, stopGraceSeconds } from '../../lib/sessions/stop-request.mjs';
import { outputTasks, selectTargets, trackedRecords } from './lib/targets.mjs';

const run = promisify(execFile);
const usage = 'Usage: hive-manager tasks status|stop SESSION_OR_EXECUTION_UUID_OR_TASK_URL [--collect] [--output-format json|text|links-notation] [--force | --stop-timeout SECONDS]\nA repository URL selects matching tasks. Ambiguous stops require an exact ID.';

// start-command reports a cancelled pending recovery as successful without
// delivering a signal. Accept one receipt for the requested execution only.
function controlReceipt(stdout, action, target, expectedUuid) {
  const fields = new Map();
  const lines = stdout.trimEnd().split(/\r?\n/);
  const uncertain = new Error('Stop unconfirmed. Check task status before retrying.');
  if (lines.shift() !== 'executionControl') throw uncertain;
  for (const line of lines) {
    const match = /^ {2}(action|identifier|uuid|status) (.*)$/.exec(line);
    if (!match) continue;
    if (fields.has(match[1])) throw uncertain;
    fields.set(match[1], match[2]);
  }
  const uuid = fields.get('uuid');
  if (fields.get('action') !== action || fields.get('identifier') !== target || !taskUuidPattern.test(uuid ?? '') || (expectedUuid && uuid !== expectedUuid)) throw uncertain;
  const state = fields.get('status');
  if (state === 'recovery-cancelled') return { recoveryCancelled: true, delivered: false };
  if (state !== (action === 'terminate' ? 'terminated' : 'signal-sent')) throw uncertain;
  return { delivered: true };
}

async function main() {
  const {
    values,
    positionals: [action, target, ...extra],
  } = parseArgs({ allowPositionals: true, options: { collect: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, force: { type: 'boolean' }, 'stop-timeout': { type: 'string' }, 'output-format': { type: 'string', default: 'text' } } });
  if (values.help) return console.log(usage);
  const format = values['output-format'];
  if (!target || extra.length || !['json', 'links-notation', 'text'].includes(format) || !['stop', 'status'].includes(action) || (values['stop-timeout'] !== undefined && !/^\d+$/.test(values['stop-timeout']))) throw new Error(usage);
  const url = taskLink(target);
  if (!url && !/^[\w.-]+$/.test(target)) throw new Error(usage);
  const grace = values.force ? 0 : stopGraceSeconds(values['stop-timeout']);
  const args = action === 'stop' ? ['--stop-timeout', String(grace)] : ['--output-format', format];
  const options = { timeout: (grace + 5) * 1000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 };
  if (values.collect && action !== 'status') throw new Error(usage);
  const tasks = await trackedRecords({ report: values.collect });
  const matches = selectTargets(tasks, target).filter(task => !url || action !== 'stop' || url.type === 'repo' || matchesStopLink(target, task));
  if (values.collect) {
    if (!matches.length || (!url && matches.length !== 1)) throw new Error('Specify a tracked execution UUID.');
    const results = [];
    for (const task of matches) results.push(await collectTaskEvidence(tasks, { uuid: task.uuid }));
    return outputTasks(url ? results : results[0], format);
  }
  if (!url && matches.length > 1) throw new Error('Multiple executions match. Specify an unambiguous execution UUID.');
  if (!matches.length && !url) {
    // Preserve start-command aliases and records outside the current list.
    const { stdout } = await run('$', ['--' + action, target, ...args], options);
    if (action === 'stop') controlReceipt(stdout, action, target, taskUuidPattern.test(target) ? target : undefined);
    return process.stdout.write(stdout);
  }
  const selected = matches.filter(task => action === 'status' || ['executing', 'running', 'paused', 'launching', 'starting'].includes(task.status));
  if (action === 'stop' && url && selected.length > 1 && (url.type !== 'repo' || new Set(selected.map(task => task.operation)).size > 1 || new Set(selected.map(task => task.stopRequester)).size > 1 || new Set(selected.map(task => task.url || task.command)).size < selected.length)) throw new Error('Multiple operations or tasks match. Specify a session or execution UUID.');
  if (!selected.length) throw new Error('No matching ' + (action === 'stop' ? 'live ' : '') + 'tasks.');
  const records = await Promise.all(
    selected.map(async task => {
      const { uuid, sessionId, sessionName, status, launchPending = Boolean(task.options?.launchPending), stopPending = false } = task;
      const result = { uuid, operation: task.operation, sessionId, sessionName, status, launchPending, stopPending: stopPending || Boolean(task.options?.stopRequestedAt && status === 'executing') };
      try {
        if (action === 'status') {
          if (status === 'launching') return result;
          const { stdout } = await run('$', ['--status', uuid, '--output-format', 'json'], options);
          const observed = JSON.parse(stdout);
          if (observed?.uuid !== uuid || typeof observed.status !== 'string' || !observed.status) throw new Error('Task status unconfirmed for this execution.');
          return { ...result, ...observed };
        }
        if (status === 'launching' || launchPending) {
          await requestLaunchStop(sessionId || sessionName || uuid, grace === 0, grace);
          return { ...result, stopPending: true };
        }
        const backend = task.options?.isolated || task.isolation;
        if (backend === 'docker') {
          const intent = { executionUuid: uuid, container: sessionName || task.options?.sessionName || sessionId, containerId: task.processIds?.containerId || task.options?.containerId, stopAttempts: 0, force: !!values.force, timeoutSeconds: grace };
          const save = () => requestLaunchStop(sessionId || sessionName || uuid, intent.force, grace, intent);
          await save();
          const receipt = await stopDockerExecution(intent, { current: () => true, save });
          if (!receipt.exited) process.exitCode = 1;
          return { ...result, ...receipt, stopPending: receipt.pending };
        }
        const stopArgs = backend && backend !== 'docker' ? [values.force ? '--terminate' : '--stop', uuid] : ['--stop', uuid, ...args];
        const { stdout } = await run('$', stopArgs, options);
        return { ...result, stopPending: true, ...controlReceipt(stdout, stopArgs[0].slice(2), uuid, uuid) };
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
