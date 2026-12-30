/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireAliasLock } from '../src/lib/runtime/modules/use-m-single-flight.mjs';

async function root(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'alias-lock-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
test('late release cannot remove the next alias owner', async t => {
  const lockRoot = await root(t);
  const first = await acquireAliasLock('a', { lockRoot, heartbeatMs: 60000 });
  t.after(first.release);
  const next = await acquireAliasLock('a', { lockRoot, now: () => Date.now() + 60000 });
  t.after(next.release);
  assert.ok(next.acquired);
  await first.release();
  assert.ok((await fs.stat(next.path)).isDirectory());
  await next.release();
  await assert.rejects(fs.stat(next.path), { code: 'ENOENT' });
});

for (const code of ['EACCES', 'EIO', 'ENOENT'])
  test('alias metadata ' + code + ' cannot spin beyond the deadline', async () => {
    let probes = 0,
      clock = 0;
    const logs = [];
    const missing = async () => {
      throw Object.assign(new Error('metadata'), { code });
    };
    const lock = await acquireAliasLock('a', {
      lockRoot: 'fixture',
      now: () => clock,
      timeoutMs: 10,
      pollMs: 5,
      sleep: async ms => {
        clock += ms;
      },
      log: message => logs.push(message),
      fs: {
        mkdir: async (_file, options) => {
          if (options?.recursive) return;
          if (++probes > 6) throw Object.assign(new Error('safety bound'), { code: 'EIO' });
          throw Object.assign(new Error('held'), { code: 'EEXIST' });
        },
        stat: missing,
        lstat: missing,
      },
    });
    assert.equal(lock.acquired, false);
    assert.ok(probes <= 4);
    assert.match(logs.join(' '), /EACCES|EIO|timed out/);
  });

test('a stale lock with unrelated contents is retained', async t => {
  const lockRoot = await root(t);
  const dir = join(lockRoot, 'a.lock');
  await fs.mkdir(dir);
  await fs.writeFile(join(dir, 'unrelated'), 'keep');
  let clock = Date.now() + 60000;
  const lock = await acquireAliasLock('a', {
    lockRoot,
    now: () => clock,
    sleep: async ms => {
      clock += ms;
    },
    timeoutMs: 10,
    pollMs: 5,
  });
  t.after(lock.release);
  assert.equal(lock.acquired, false);
  assert.equal(await fs.readFile(join(dir, 'unrelated'), 'utf8'), 'keep');
});
