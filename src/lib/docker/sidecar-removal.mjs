import { confirmedDockerOutput, dockerObjectAbsent } from './receipt.mjs';
import { DEFAULT_DOCKER_TIMEOUT_MS, dockerErrorMessage } from './sidecar.mjs';

const fullId = /^[a-f0-9]{64}$/u;

async function inspect({ run, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS, label }, name, kind = 'container') {
  const fields = kind === 'container' ? ['.Id', '.Name', `(index .Config.Labels "${label}")`, '.State.Status', '.State.StartedAt'] : ['.Id', '.Name', `(index .Labels "${label}")`, '.Internal', '(len .Containers)'];
  const format = '[' + fields.map(field => '{{json ' + field + '}}').join(',') + ']';
  let result;
  try {
    result = await run('docker', [kind, 'inspect', '--format', format, '--', name], { timeout: timeoutMs, encoding: 'utf8' });
  } catch (error) {
    if (dockerObjectAbsent(kind, name, error)) return null;
    throw new Error('Could not verify sidecar ' + kind + ' for removal', { cause: error });
  }
  if (!confirmedDockerOutput(result)) throw new Error('Incomplete sidecar removal inspection');
  let fieldsRead;
  try {
    fieldsRead = JSON.parse(result.stdout);
  } catch {
    throw new Error('Malformed sidecar removal inspection');
  }
  if (!Array.isArray(fieldsRead) || fieldsRead.length !== 5 || typeof fieldsRead[0] !== 'string' || !fullId.test(fieldsRead[0])) throw new Error('Incomplete sidecar identity');
  return fieldsRead;
}

// A disconnect after stop or rm can hide a completed operation. Do not replay it.
async function mutate({ run, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS }, args) {
  try {
    const result = await run('docker', args, { timeout: timeoutMs, encoding: 'utf8' });
    return confirmedDockerOutput(result) && result.stdout.trim() === args.at(-1) ? null : 'Incomplete acknowledgement';
  } catch (error) {
    return dockerErrorMessage(error);
  }
}

export async function removeSidecar(options) {
  const { name, archive, expectedId, allowStop = true, anonymousVolumes = false } = options;
  const before = await inspect(options, expectedId ?? name);
  if (!before) return { stopped: false };
  const [id, actual, role, status, started] = before;
  if (actual !== '/' + name || role !== 'sidecar' || (expectedId && expectedId !== id) || typeof started !== 'string' || !Number.isFinite(Date.parse(started))) throw new Error('Sidecar removal refused because ownership is unverified');
  const warnings = [];
  if (status === 'running' && allowStop) {
    const warning = await mutate(options, ['stop', id]);
    if (warning) warnings.push(warning);
  }
  const verifyStopped = async () => {
    const current = await inspect(options, id);
    if (!current || current[0] !== id || current[1] !== actual || current[2] !== role || !['exited', 'dead', 'created'].includes(current[3]) || current[4] !== started) throw new Error('Sidecar removal refused because stopped generation was not confirmed');
  };
  await verifyStopped();
  if (archive) {
    const receipt = await archive(id);
    if (receipt.error) warnings.push(receipt.error);
    await verifyStopped();
  }
  const warning = await mutate(options, ['rm', ...(anonymousVolumes ? ['--volumes'] : []), '--', id]);
  if (warning) warnings.push(warning);
  if ((await inspect(options, id)) || (await inspect(options, name))) throw new Error('Sidecar removal not confirmed' + (warning ? ' - ' + warning : ''));
  return { stopped: true, warnings };
}

export async function removeSidecarNetwork(options) {
  const { network } = options;
  const before = await inspect(options, network, 'network');
  if (!before) return;
  const [id, name, role, internal, attached] = before;
  if (network !== name || role !== 'network' || internal !== true || !Number.isSafeInteger(attached) || attached < 0) throw new Error('Sidecar network is not an idle managed network');
  if (attached > 0) return 'Sidecar network retained because other containers remain attached';
  const warning = await mutate(options, ['network', 'rm', id]);
  if ((await inspect(options, id, 'network')) || (await inspect(options, network, 'network'))) throw new Error('Sidecar network removal not confirmed' + (warning ? ' - ' + warning : ''));
  return warning;
}
