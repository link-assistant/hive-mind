/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classifyAgentSnapshotStores, measureAgentSnapshotUsage, reclaimAgentSnapshotStores } from '../src/lib/agents/snapshot-store.mjs';

async function fixture(t) {
  const dataHome = await fs.mkdtemp(join(tmpdir(), 'snapshot store-'));
  t.after(() => fs.rm(dataHome, { recursive: true, force: true }));
  const store = join(dataHome, 'snapshot', 'example');
  await fs.mkdir(store, { recursive: true });
  await fs.mkdir(join(dataHome, 'storage', 'project'), { recursive: true });
  const record = join(dataHome, 'storage', 'project', 'example.json');
  // Freeze the classifier clock relative to the filesystem's fractional mtime.
  const { mtimeMs } = await fs.stat(store);
  return { store, record, dataHome, minIdleMs: 0, now: () => Math.ceil(mtimeMs) };
}

test('unreadable or malformed snapshot ownership cannot establish an orphan', async t => {
  const f = await fixture(t);
  for (const record of ['{', '{}', '{"worktree":"relative"}', JSON.stringify({ id: 'other', worktree: join(f.dataHome, 'missing') })]) {
    await fs.writeFile(f.record, record);
    const plan = await classifyAgentSnapshotStores(f);
    assert.equal(plan.orphaned.length, 0, record);
  }
  await fs.writeFile(f.record, JSON.stringify({ worktree: f.dataHome }));
  for (const key of ['readFile', 'stat']) {
    const fileSystem = {
      ...fs,
      [key]: async () => {
        throw Object.assign(new Error('private'), { code: 'EACCES' });
      },
    };
    const plan = await classifyAgentSnapshotStores({ ...f, fileSystem });
    assert.equal(plan.orphaned.length, 0);
    assert.equal(plan.keep[0].reason, 'ownership_unknown');
  }
});

test('a worktree reappearing after planning preserves its snapshot', async t => {
  const f = await fixture(t);
  const worktree = join(f.dataHome, 'checkout');
  await fs.writeFile(f.record, JSON.stringify({ worktree }));
  const result = await reclaimAgentSnapshotStores({
    ...f,
    getFreeMB: async () => {
      await fs.mkdir(worktree, { recursive: true });
      return 0;
    },
  });
  assert.deepEqual(result.removed, []);
  assert.equal((await fs.stat(f.store)).isDirectory(), true);
});

test('a snapshot newer than the classifier clock stays protected even at zero minimum age', async t => {
  const f = await fixture(t);
  const { mtimeMs } = await fs.stat(f.store);
  const result = await reclaimAgentSnapshotStores({ ...f, now: () => mtimeMs - 0.5 });
  assert.equal(result.skipped[0].reason, 'recently_modified');
  assert.equal((await fs.stat(f.store)).isDirectory(), true);
});

test('absence is checked after snapshot removal and incomplete measurements stay partial', async t => {
  const f = await fixture(t);
  const result = await reclaimAgentSnapshotStores({ ...f, remove: async () => {} });
  assert.deepEqual(result.removed, []);
  assert.equal(result.skipped[0].reason, 'remove_failed');
  const fileSystem = {
    ...fs,
    readdir: async dir => {
      if (dir === f.store) throw Object.assign(new Error('private'), { code: 'EACCES' });
      return fs.readdir(dir);
    },
  };
  assert.equal((await measureAgentSnapshotUsage({ ...f, fileSystem })).truncated, true);
});

test('replaced snapshots survive confirmation and missing measurements remain visible on replay', async t => {
  const f = await fixture(t);
  const result = await reclaimAgentSnapshotStores({
    ...f,
    getFreeMB: async () => {
      await fs.rename(f.store, f.store + '-old');
      await fs.mkdir(f.store);
      return 0;
    },
  });
  assert.deepEqual(result.removed, []);
  assert.equal((await fs.stat(f.store)).isDirectory(), true);
  const fileSystem = {
    ...fs,
    readdir: async () => {
      throw Object.assign(new Error('private'), { code: 'EACCES' });
    },
  };
  const { buildResourceMarker, parseResourceMarkers, recordResourceSnapshot } = await import('../src/lib/cli/solve/resource-diagnostics.mjs');
  const log = [];
  const snapshot = await recordResourceSnapshot({ phase: 'after_agent', log: async line => log.push(line), capture: async () => ({ phase: 'after_agent' }), measureAgentState: () => measureAgentSnapshotUsage({ ...f, fileSystem }) });
  assert.equal(parseResourceMarkers(buildResourceMarker(snapshot)).markers[0].agentState?.truncated, true);
  assert.equal(parseResourceMarkers(buildResourceMarker(snapshot)).markers[0].agentState?.count, null);
  assert.match(log.join(' '), /snapshot stores.*unavailable/i);
});
