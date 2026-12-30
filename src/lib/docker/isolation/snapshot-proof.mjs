import { unchangedDockerLayer } from '../../sessions/monitor/docker-preservation.mjs';

const fields = ['.Id', '.Name', '(index .Config.Labels "start-command.uuid")', '.State.Status', '.State.StartedAt', '.State.FinishedAt', '.State.ExitCode', '.Image', '(index .Config.Labels "start-command.snapshot-image")'];
const format = '[' + fields.map(field => '{{json ' + field + '}}').join(',') + ']';
const options = { timeout: 5000, maxBuffer: 65536 };
const fullId = /^[a-f0-9]{64}$/u;
const imageId = /^sha256:[a-f0-9]{64}$/u;

// Docker refuses a non-forced removal by ID when other tags or containers
// still reference it. Removing by the tag alone could affect a new owner.
export async function removeOwnedSnapshot(image, executionUuid, run, expectedId) {
  if (!executionUuid) return false;
  const format = '[{{json .Id}},{{json .RepoTags}},{{json (index .Config.Labels "start-command.uuid")}}]';
  const inspect = await run('docker', ['image', 'inspect', '--format', format, '--', image], options);
  if (!confirmed(inspect)) return false;
  const [id, tags, uuid] = JSON.parse(inspect.stdout);
  if (uuid !== executionUuid || !imageId.test(id) || (expectedId && id !== expectedId) || !Array.isArray(tags) || tags.length !== 1 || tags[0] !== image) return false;
  const removal = await run('docker', ['image', 'rm', '--', id], { timeout: 10000, maxBuffer: 65536 });
  return confirmed(removal) && removal.stdout.split(/\r?\n/).includes('Deleted: ' + id);
}

function confirmed(receipt) {
  return typeof receipt?.stdout === 'string' && !receipt.stderr && !receipt.signal && (receipt.code === undefined || receipt.code === 0);
}

export async function removeStoppedContainer(id, run) {
  if (!fullId.test(id)) return false;
  const removal = await run('docker', ['rm', '--', id], { timeout: 10000, maxBuffer: 65536 });
  return confirmed(removal) && removal.stdout.trim() === id;
}

// A launch acknowledgement or a matching name does not prove that either
// container is disposable. Check both generations around the layer walk.
// Return immutable IDs only. Missing evidence leaves both objects in place.
export async function verifySnapshotCleanup(result, { originalName, originalId, executionUuid, run, failed = false }) {
  const { mode, sessionName, previousSessionName, snapshotImage, uuid } = result || {};
  if (mode !== 'docker-snapshot' || !executionUuid || executionUuid !== uuid || !fullId.test(originalId) || !originalName || previousSessionName !== originalName || typeof sessionName !== 'string' || !sessionName.startsWith(originalName)) return;
  const attempt = /^-resume-([1-9]\d*)$/.exec(sessionName.slice(originalName.length))?.[1];
  if (!attempt || snapshotImage !== snapshotImageName(originalName, attempt)) return;

  const inspect = async () => {
    const read = async (kind, template, name) => {
      const receipt = await run('docker', [kind, 'inspect', '--format', template, '--', name], options);
      return confirmed(receipt) ? JSON.parse(receipt.stdout) : null;
    };
    const source = await read('container', format, originalId);
    if (!source || source[0] !== originalId || source[1] !== '/' + originalName || source[2] !== uuid || source[3] !== 'exited' || !(Date.parse(source[4]) <= Date.parse(source[5]))) return;
    const replacement = await read('container', format, sessionName);
    if (!replacement) return;
    const [id, name, owner, state, start, end, code, image, tag] = replacement;
    if (!fullId.test(id) || id === originalId || name !== '/' + sessionName || owner !== uuid || tag !== snapshotImage || !imageId.test(image) || !(Date.parse(start) >= Date.parse(source[5]))) return;
    if (failed) {
      const duration = Date.parse(end) - Date.parse(start);
      if (state !== 'exited' || ![126, 127].includes(code) || !(duration >= 0 && duration <= 10000)) return;
    } else if (state !== 'running') return;
    if (image !== (await read('image', '{{json .Id}}', snapshotImage))) return;
    return { source, replacement };
  };
  const pair = await inspect();
  if (!pair) return;
  const id = failed ? pair.replacement[0] : originalId;
  if (!(await unchangedDockerLayer(id, run, async () => JSON.stringify(await inspect()) === JSON.stringify(pair)))) return;
  return { id, image: pair.replacement[7] };
}

/** start-command's image name for a snapshot (`buildSnapshotImageName`). */
export function snapshotImageName(sessionName, attempt) {
  const sanitized = String(sessionName)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+/, '');
  return `start-command-resume/${sanitized || 'session'}:${attempt}`;
}
