// The execution store can be blocked in synchronous clink index maintenance.
// Route control by Docker's reserved start-command label, never by name alone.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { boundedProbe } from '../../runtime/probe-deadline.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { stopGraceSeconds } from '../../sessions/stop-request.mjs';
import { markDockerTaskForStop } from '../container-control.mjs';

const run = promisify(execFile);
const format = '[' + ['.Id', '.Name', '(index .Config.Labels "start-command.uuid")', '.State.StartedAt', '.State.Status', '.State.ExitCode', '.State.OOMKilled'].map(field => '{{json ' + field + '}}').join(',') + ']';
const live = state => ['running', 'paused'].includes(state);
const exited = state => ['exited', 'dead'].includes(state);

export async function stopDockerExecution(intent, { current, save, signal, progress, docker = (args, options) => run('docker', args, options), retain = markDockerTaskForStop, stageMs = 4000 }) {
  const timings = {};
  const warnings = [];
  let stage, observation;
  const timed = async (name, work, timeout = stageMs) => {
    stage = name;
    const start = globalThis.performance.now();
    const deadline = AbortSignal.timeout(timeout);
    try {
      return await boundedProbe('stop ' + name, () => work({ signal: deadline, timeout, killSignal: 'SIGKILL', maxBuffer: 8192 }), deadline);
    } finally {
      timings[name] = Math.ceil(globalThis.performance.now() - start);
    }
  };
  const warn = error => warnings.push(stage + ': ' + sanitizeCredentialText(error.stderr?.trim() || error.message).slice(0, 300));
  const check = () => {
    signal?.throwIfAborted();
    if (!current()) throw new Error('Tracked execution changed');
  };
  const inspect = async name => {
    const { containerId, container, executionUuid, startedAt } = intent;
    if (!executionUuid || !container || (containerId && !/^[a-f0-9]{64}$/.test(containerId))) throw new Error('Missing execution identity');
    const { stdout } = await timed(name, opts => docker(['inspect', '--type', 'container', '--format', format, '--', containerId || container], opts));
    const [id, actual, uuid, started, state, exitCode, oom] = JSON.parse(stdout);
    if (!/^[a-f0-9]{64}$/.test(id) || (containerId && id !== containerId) || actual !== '/' + container || uuid !== executionUuid || !started || (startedAt && started !== startedAt)) throw new Error('Docker execution identity changed');
    if (live(state)) Object.assign(intent, { containerId: id, startedAt: started });
    return { state, exitCode, oom, at: new Date().toISOString() };
  };
  try {
    check();
    observation = await inspect('lookup');
    if (live(observation.state) && !intent.dispatchedAt && intent.stopAttempts < 2) {
      check();
      await timed('retention', () => retain(intent.containerId));
      check();
      intent.stopAttempts++;
      await timed('persistence', save);
      check();
      observation = await inspect('recheck');
      if (observation.state === 'paused') {
        check();
        await timed('unpause', opts => docker(['unpause', intent.containerId], opts));
      }
      if (live(observation.state)) {
        check();
        // docker stop escalates to SIGKILL when its grace expires. Only
        // explicit force authorizes that signal, including after a restart.
        observation = null;
        const sig = intent.force ? 'KILL' : 'TERM';
        await timed('dispatch', opts => docker(['kill', '--signal=' + sig, intent.containerId], opts));
        intent.dispatchedAt = new Date().toISOString();
        progress?.('dispatched', sig);
        try {
          await timed('receipt', save);
        } catch (error) {
          warn(error);
        }
        const grace = stopGraceSeconds(intent.timeoutSeconds);
        try {
          await timed('grace', opts => docker(['wait', intent.containerId], opts), intent.force ? stageMs : Math.max(1, grace * 1000));
        } catch (error) {
          warn(error);
        }
      }
    }
  } catch (error) {
    warn(error);
  }
  if (intent.containerId && !exited(observation?.state)) {
    observation = null;
    try {
      observation = await inspect('verification');
    } catch (error) {
      warn(error);
    }
  }
  const state = observation?.state || 'unknown';
  const done = exited(state);
  const delivered = !!intent.dispatchedAt;
  const retry = !done && !delivered && intent.stopAttempts < 2;
  const lastActivity = observation?.at || intent.lastActivity;
  if (lastActivity) intent.lastActivity = lastActivity;
  return { success: true, backend: 'docker', stage, state, timings, delivered, exited: done, pending: !done, interrupted: !done, retry, lastActivity, exitCode: done ? observation.exitCode : undefined, oom: done ? observation.oom : undefined, warning: [...warnings, ...(done && !delivered ? ['Exit observed. Stop delivery unconfirmed.'] : [])].join('\n') };
}
