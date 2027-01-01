import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const docker = async args => (await run('docker', args, { timeout: 3000, maxBuffer: 65536 })).stdout.trim();
const format = '[' + ['.Id', '.Name', '(index .Config.Labels "start-command.uuid")', '.State.StartedAt', '.State.Status', '.State.FinishedAt', '.State.ExitCode', '(index .Config.Labels "start-command.session")'].map(key => '{{json ' + key + '}}').join(',') + ']';

export async function inspect(task, read = docker) {
  if (!/^[a-f0-9]{64}$/.test(task.containerId) || !task.execution) throw new Error('Missing immutable task identity');
  const [id, name, uuid, started, state, finished, exitCode, session] = JSON.parse(await read(['inspect', '--type', 'container', '--format', format, '--', task.containerId]));
  if (id !== task.containerId || name !== '/' + task.name || uuid !== task.execution || !(Date.parse(started) > 0) || (task.started && task.started !== started)) throw new Error('Task identity changed');
  return { started, state, ...(finished && { finished, exitCode, session }) };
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

const validPath = value =>
  typeof value === 'string' &&
  value.length <= 4096 &&
  value.startsWith('/') &&
  !value.includes('\0') &&
  value
    .slice(1)
    .split('/')
    .every(part => part && part !== '.' && part !== '..');
const validSource = value => validPath(value) || (typeof value === 'string' && /^volume:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(value));

function intersects(mount, sources) {
  if (!mount.RW || mount.Type === 'tmpfs') return false;
  return sources.some(source => (source.startsWith('volume:') ? mount.Type === 'volume' && mount.Name === source.slice(7) : mount.Source === '/' || mount.Source === source || mount.Source.startsWith(source + '/') || source.startsWith(mount.Source + '/')));
}

// Only the local Docker client can establish task ownership. The host
// service reports device roles, never paths, Docker IDs or pause targets.
export async function scopeMounts(volumes, sessions, mapping, read = docker) {
  for (const volume of volumes) delete volume.writers;
  if (mapping === undefined) return true;
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return false;
  const roles = new Set(volumes.flatMap(volume => volume.roles));
  const entries = Object.entries(mapping);
  if (!entries.length || entries.length > 16 || entries.some(([role, sources]) => !role.startsWith('mount.') || !roles.has(role) || !Array.isArray(sources) || !sources.length || sources.length > 32 || !sources.every(validSource))) return false;
  const dedicated = volumes.filter(volume => volume.roles.every(role => Object.hasOwn(mapping, role)));
  if (!dedicated.length) return true;
  const tasks = new Map(sessions.map(({ sessionName, sessionInfo: info }) => [info.observedContainerId, { name: info.dockerContainerName || info.containerName || sessionName, execution: info.executionUuid }]));
  if (tasks.size > 128 || tasks.size !== sessions.length || [...tasks.keys()].some(id => !/^[a-f0-9]{64}$/.test(id))) return false;
  const writers = new Map(dedicated.map(volume => [volume, new Set()]));
  try {
    if (tasks.size) {
      const template = '[{{json .Id}},{{json .Name}},{{json (index .Config.Labels "start-command.uuid")}},{{json .Mounts}}]';
      const result = await read(['inspect', '--type', 'container', '--format', template, '--', ...tasks.keys()]);
      for (const line of result.split('\n')) {
        const [id, name, execution, mounts] = JSON.parse(line);
        const task = tasks.get(id);
        if (!task || name !== '/' + task.name || !execution || execution !== task.execution || !Array.isArray(mounts)) return false;
        tasks.delete(id);
        if (mounts.some(m => typeof m.RW !== 'boolean' || (m.RW && m.Type !== 'tmpfs' && (!['bind', 'volume'].includes(m.Type) || (m.Source !== '/' && !validPath(m.Source)) || (m.Type === 'volume' && !m.Name))))) return false;
        for (const [volume, owners] of writers) {
          const sources = volume.roles.flatMap(role => mapping[role]);
          if (mounts.some(mount => intersects(mount, sources))) owners.add(execution);
        }
      }
    }
  } catch {
    return false;
  }
  // Publish only a complete snapshot. A partial inspect must never exempt a writer.
  if (tasks.size) return false;
  for (const [volume, owners] of writers) volume.writers = owners;
  return true;
}
