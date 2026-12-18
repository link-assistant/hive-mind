/**
 * @hive-mind-test-suite default,pr-essential
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { incidentGitHub } from '../src/hive-manager/task/lib/incident-github.mjs';
import { currentLockOwner, withStateLock } from '../src/state-lock.lib.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'incident-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('reclaim a dead publisher, renew its replacement and respect a changed owner', { timeout: 5000 }, async t => {
  const lockPath = await fixture(t);
  const owner = join(lockPath, 'owner.json');
  const read = async () => JSON.parse(await readFile(owner, 'utf8'));
  const dead = { ...currentLockOwner(), pid: process.pid + 1 };
  await writeFile(owner, JSON.stringify(dead));
  const options = { lockPath, mode: 'pid', heartbeatMs: 20, isAlive: () => false, timeoutMs: 100, pollMs: 5 };
  await withStateLock(
    'incident',
    async () => {
      const start = await read();
      assert.equal(start.pid, process.pid);
      const heartbeat = async () => JSON.parse(await readFile(join(lockPath, start.heartbeatFile), 'utf8')).heartbeatAt;
      const initial = await heartbeat();
      assert.ok(initial >= start.acquiredAt);
      await assert.rejects(withStateLock('incident', assert.fail, options), /Timed out/);
      assert.ok((await heartbeat()) > initial);
      await writeFile(owner, JSON.stringify(dead));
    },
    options
  );
  assert.deepEqual(await read(), dead);
  await withStateLock('incident', async () => {}, options);
  await mkdir(lockPath);
});

test('GitHub reads back off and a stuck mutation is killed once without exposing the body', { timeout: 8000 }, async t => {
  const dir = await fixture(t);
  const original = process.env.PATH;
  t.after(() => {
    process.env.PATH = original;
  });
  process.env.PATH = `${dir}:${original}`;
  // github-retry-ok: fake CLI records calls locally.
  await writeFile(
    join(dir, 'gh'),
    `#!/bin/sh
echo "$1" >> "${dir}/calls"
if [ "$1" = api ]; then
  if [ ! -e "${dir}/retry" ]; then
    touch "${dir}/retry"
    echo 'TLS handshake timeout' >&2
    exit 1
  fi
  echo '{}'
elif [ "$2" = comment ]; then
  if [ ! -e "${dir}/comment" ]; then
    touch "${dir}/comment"
    echo 'Post "https://api.github.com/graphql": dial tcp connection refused' >&2
    exit 1
  fi
  echo ok
else
  trap '' TERM
  exec sleep 4
fi
`,
    { mode: 0o700 }
  );
  const start = Date.now();
  assert.deepEqual(await incidentGitHub(['api'], { read: true }), {});
  assert.ok(Date.now() - start >= 900);
  assert.equal(await incidentGitHub(['issue', 'comment']), 'ok');
  const writing = Date.now();
  await assert.rejects(incidentGitHub(['issue', 'create', '--body', 'private'], { timeout: 200 }), error => {
    assert.match(error.message, /issue create failed after 1 .*timed out/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.ok(Date.now() - writing < 3000);
  assert.equal(await readFile(join(dir, 'calls'), 'utf8'), 'api\napi\nissue\nissue\nissue\n');
});
