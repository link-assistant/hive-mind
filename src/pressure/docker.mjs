import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const docker = async args => (await run('docker', args, { timeout: 3000, maxBuffer: 65536 })).stdout.trim();
const format = '[' + ['.Id', '.Name', '(index .Config.Labels "start-command.uuid")', '.State.StartedAt', '.State.Status'].map(key => '{{json ' + key + '}}').join(',') + ']';

export async function inspect(task, read = docker) {
  if (!/^[a-f0-9]{64}$/.test(task.containerId) || !task.execution) throw new Error('Missing immutable task identity');
  const [id, name, uuid, started, state] = JSON.parse(await read(['inspect', '--type', 'container', '--format', format, '--', task.containerId]));
  if (id !== task.containerId || name !== '/' + task.name || uuid !== task.execution || !(Date.parse(started) > 0) || (task.started && task.started !== started)) throw new Error('Task identity changed');
  return { started, state };
}

export async function change(task, pause, { current, persist, read = docker }) {
  const previous = pause ? 'running' : 'paused';
  const expected = pause ? 'paused' : 'running';
  const check = async () => {
    const { state, started } = await inspect(task, read);
    if (state !== previous || !current()) throw new Error('Task state changed');
    task.started = started;
  };
  await check();
  await persist('pending');
  await check();
  let acknowledged = false;
  try {
    acknowledged = (await read([pause ? 'pause' : 'unpause', task.containerId])) === task.containerId;
  } catch {
    /* Resolve a lost response against the exact generation below. */
  }
  const { state } = await inspect(task, read);
  if (!current() || state !== expected || (!acknowledged && pause)) throw new Error('Pause ownership or outcome unverified');
  await persist('confirmed');
  return { success: true, status: pause ? 'paused' : 'unpaused' };
}

export async function workingSets(ids, read = docker) {
  const usage = new Map();
  if (!ids.length) return usage;
  const output = await read(['stats', '--no-stream', '--no-trunc', '--format', '{{.ID}} {{.MemUsage}}', '--', ...ids]);
  for (const line of output.split('\n')) {
    const match = /^([a-f0-9]{64}) ([\d.]+)(B|KiB|MiB|GiB|TiB) /.exec(line);
    if (match && ids.includes(match[1])) usage.set(match[1], Math.round(Number(match[2]) * 1024 ** ['B', 'KiB', 'MiB', 'GiB', 'TiB'].indexOf(match[3])));
  }
  return usage;
}
