import { confirmedDockerOutput } from '../receipt.mjs';
import { buildDockerStartGatePath, buildDockerStartGatedCommand } from './start-gate.mjs';

const fields = ['.Id', '.Name', '(index .Config.Labels "start-command.uuid")', '.State.Status', '.State.StartedAt', '.State.FinishedAt', '.Config.Entrypoint', '.Config.Cmd', '.HostConfig.AutoRemove', '.HostConfig.RestartPolicy.Name', '.Mounts'];
const format = '[' + fields.map(field => '{{json ' + field + '}}').join(',') + ']';
const options = { timeout: 5000, maxBuffer: 65536 };

// Only the legacy gate can be reused. Current one-use handshakes and
// start-command handoffs have their own resume protocol.
export function legacyGate(argv) {
  if (argv.length !== 3 || !['sh', '/bin/sh'].includes(argv[0]) || argv[1] !== '-c' || typeof argv[2] !== 'string') return null;
  const script = argv[2];
  const name = /^gate='\/tmp\/hive-mind-disk-baseline-([a-zA-Z0-9_.-]+)'; /.exec(script)?.[1];
  if (!name) return null;
  const path = buildDockerStartGatePath(name);
  const legacy = `gate='${path}'; while [ ! -e "$gate" ]; do sleep 0.1; done; rm -f "$gate"; exec `;
  return script.startsWith(legacy) || script.startsWith(buildDockerStartGatedCommand('', name, { failClosed: true })) ? path : null;
}

async function absent(run, id, path) {
  try {
    await run('docker', ['cp', id + ':' + path, '-'], options);
    return false;
  } catch (error) {
    return error.code === 1 && !error.signal && !error.killed && !error.stdout && error.stderr?.trim() === 'Error response from daemon: Could not find the file ' + path + ' in container ' + id;
  }
}

// Re-read inside the snapshot queue. The name and a previous description
// alone cannot tell whether the original stopped container is still there.
export async function beginPrune(name, { originalId: id, executionUuid, run, cancelled }) {
  if (!executionUuid || !/^[a-f0-9]{64}$/.test(id)) return null;
  const read = async () => {
    const inspection = await run('docker', ['container', 'inspect', '--format', format, '--', id], options);
    if (!confirmedDockerOutput(inspection)) return null;
    const [actual, label, uuid, status, start, end, entry, cmd, auto, policy, mounts] = JSON.parse(inspection.stdout);
    if (actual !== id || label !== '/' + name || uuid !== executionUuid || auto !== false || !['no', ''].includes(policy) || !Array.isArray(mounts)) return null;
    if (mounts.some(m => !m?.Destination || ['/', '/tmp'].includes(m.Destination) || m.Destination.startsWith('/tmp/'))) return null;
    const gate = legacyGate([...(entry || []), ...(cmd || [])]);
    if (!gate || !Number.isFinite(Date.parse(start))) return null;
    return { status, start, end, gate };
  };
  const before = await read();
  if (before?.status !== 'exited' || !(Date.parse(before.end) >= Date.parse(before.start))) return null;
  if (!(await absent(run, id, before.gate)) || JSON.stringify(await read()) !== JSON.stringify(before) || cancelled()) return null;
  // From here even a lost reply could mean a running container.
  const unknown = { uncertain: true };
  try {
    const started = await run('docker', ['start', id], options);
    if (!confirmedDockerOutput(started) || started.stdout.trim() !== id) return unknown;
    const active = await read();
    if (active?.status !== 'running' || !(Date.parse(active.start) > Date.parse(before.end))) return unknown;
    return {
      id,
      async stop() {
        const current = await read();
        if (current?.start !== active.start) return false;
        if (current.status === 'running') await run('docker', ['kill', id], options);
        const final = await read();
        return final?.status === 'exited' && final.start === active.start && Date.parse(final.end) >= Date.parse(active.start);
      },
    };
  } catch {
    return unknown;
  }
}
