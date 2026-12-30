import { confirmedDockerOutput, dockerContainerAbsent } from '../docker/receipt.mjs';
import { DEFAULT_DOCKER_TIMEOUT_MS } from '../docker/sidecar.mjs';
import { ROUTER_SIDECAR_LABEL } from './isolation.mjs';
import { hasRouterDataVolume } from './storage-contract.mjs';

export async function archiveCommand(run, args, timeout = DEFAULT_DOCKER_TIMEOUT_MS) {
  const result = await run('docker', args, { encoding: 'utf8', timeout });
  if (!confirmedDockerOutput(result)) throw Object.assign(new Error('Incomplete Docker archive acknowledgement'), { code: result?.code, stderr: result?.stderr, signal: result?.signal, killed: result?.killed, stdout: result?.stdout });
  return result.stdout.trim();
}

// A container name can be reused. Address copies and readback to the inspected ID.
export async function archiveContainer(run, name, timeoutMs, { router = false } = {}) {
  const label = router ? ROUTER_SIDECAR_LABEL : 'start-command.uuid';
  const fields = ['.Id', '.Name', `(index .Config.Labels "${label}")`, '.State.Status', '.Mounts'];
  const format = '[' + fields.map(field => '{{json ' + field + '}}').join(',') + ']';
  let raw;
  try {
    raw = await archiveCommand(run, ['container', 'inspect', '--format', format, '--', name], timeoutMs);
  } catch (error) {
    if (dockerContainerAbsent(name, error)) return null;
    throw new Error('Docker archive container lookup failed', { cause: error });
  }
  const [id, actual, role, status, mounts] = JSON.parse(raw);
  if (!/^[a-f0-9]{64}$/u.test(id) || actual !== '/' + name || role !== (router ? 'sidecar' : name)) throw new Error('Docker archive container identity changed');
  if (router) {
    if (!hasRouterDataVolume(mounts)) throw new Error('Router archive storage not verified');
    if (status !== 'running') return null;
  } else if (!['exited', 'dead'].includes(status)) throw new Error('Session has not stopped');
  return id;
}
