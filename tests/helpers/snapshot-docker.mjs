export const originalId = 'a'.repeat(64);
export const resumedId = 'b'.repeat(64);
export const imageId = 'sha256:' + 'c'.repeat(64);

export function snapshotDocker(result, { failed = false, changed = '', replacement = {}, source = {}, restarted = false, unconfirmed = false } = {}) {
  const actions = [];
  let reads = 0;
  const run = async (binary, args) => {
    if (binary !== 'docker') throw new Error('unexpected program');
    const target = args.at(-1);
    if (args[1] === 'diff') return { stdout: changed };
    if (args[1] === 'inspect') {
      if (args[0] === 'image') return { stdout: JSON.stringify(args[3].includes('.RepoTags') ? [imageId, [target], result.uuid] : imageId) };
      const original = target === result.previousSessionName || target === originalId;
      const start = '2026-12-29T01:00:00Z';
      const record = original ? { id: originalId, name: '/' + result.previousSessionName, uuid: result.uuid, state: 'exited', start, end: '2026-12-29T01:01:00Z', code: 137, ...source } : { id: resumedId, name: '/' + result.sessionName, uuid: result.uuid, state: failed ? 'exited' : 'running', start: '2026-12-29T01:02:00Z', end: failed ? '2026-12-29T01:02:02Z' : '', code: failed ? 127 : 0, image: imageId, tag: result.snapshotImage, ...replacement };
      if (restarted && original && reads++ > 0) record.end = '2026-12-29T01:01:30Z';
      const r = record;
      return { stdout: JSON.stringify([r.id, r.name, r.uuid, r.state, r.start, r.end, r.code, r.image, r.tag]) };
    }
    actions.push(args);
    return { stdout: unconfirmed ? '' : (args[0] === 'image' ? 'Deleted: ' : '') + target + '\n' };
  };
  return { run, actions };
}
