/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectDockerImageReclaimPlan, reclaimDockerImages } from '../src/lib/docker/image-reclaim.mjs';

const repo = 'konard/hive-mind';
const id = 'sha256:' + 'a'.repeat(64);
const newest = 'sha256:' + 'b'.repeat(64);
const digest = 'sha256:' + 'c'.repeat(64);
const row = (ID, Tag, day) => ({ ID, Repository: repo, Tag, CreatedAt: '2026-12-0' + day + 'T10:00:00Z', Size: '1GB' });
const images = [row(id, 'old', 1), row(newest, 'latest', 2)];
const lines = items => items.map(item => JSON.stringify(item)).join('\n');
function daemon(options = {}) {
  const writes = [];
  const exec = async (file, args) => {
    assert.equal(file, 'docker');
    if (args[0] === 'ps') {
      if (options.denied) throw new Error('permission denied');
      return { stdout: options.ps ?? '' };
    }
    if (args[1] === 'ls') return { stdout: options.images ?? lines(images) };
    if (args[1] === 'inspect') {
      const ref = args.at(-1);
      if (ref === repo + ':latest') return { stdout: JSON.stringify([options.successor ?? newest, [ref], []]) };
      return { stdout: JSON.stringify([options.id ?? id, options.tags ?? [repo + ':old'], [repo + '@' + digest]]) };
    }
    assert.equal(args[1], 'rm');
    writes.push(args);
    return options.result ?? { stdout: 'Deleted: ' + id + '\n' };
  };
  return { exec, writes };
}

test('failed or partial Docker inventories never authorize image cleanup', async () => {
  for (const options of [{ denied: true }, { ps: 'broken' }, { ps: '{}' }, { images: lines(images) + '\n{' }, { images: lines([{ ...images[0], Tag: undefined }, images[1]]) }, { images: lines([{ ...images[0], CreatedAt: 'bad' }, images[1]]) }]) {
    const plan = await collectDockerImageReclaimPlan({ ...daemon(options), env: {} });
    assert.equal(plan, null);
  }
});
test('the replacement image, alias set and immutable removal receipt must all match', async () => {
  for (const options of [{}, { id: newest }, { tags: [repo + ':old', repo + ':latest'] }, { successor: id }, { result: { stdout: '' } }, { result: { stdout: 'Deleted: ' + newest } }, { result: { stdout: 'Deleted: ' + id, signal: 'SIGTERM' } }]) {
    const { exec, writes } = daemon(options);
    const plan = await collectDockerImageReclaimPlan({ exec, env: {} });
    const result = await reclaimDockerImages({ exec, plan });
    assert.equal(writes.length, options.id || options.tags || options.successor ? 0 : 1);
    for (const args of writes) assert.deepEqual(args, ['image', 'rm', '--no-prune', '--', id]);
    assert.equal(result.removed.length, Object.keys(options).length ? 0 : 1);
    assert.equal(result.failed.length, 1 - result.removed.length);
  }
});
test('digest-only references, pinned IDs and pinned digests survive cleanup', async () => {
  for (const pinned of [id, repo + '@' + digest]) {
    const { exec, writes } = daemon();
    const plan = await collectDockerImageReclaimPlan({ exec, protectedReferences: [pinned] });
    await reclaimDockerImages({ exec, plan });
    assert.equal(writes.length, 0);
  }
  const { exec } = daemon({ images: lines([row(id, '<none>', 1), images[1]]) });
  assert.equal((await collectDockerImageReclaimPlan({ exec, env: {} })).remove.length, 0);
});
