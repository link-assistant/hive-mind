/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createInterruptWrapper } from '../src/lib/cli/solve/interrupt.mjs';
import { prepareInterruptedLogUpload } from '../src/lib/github/logs/log-upload-snapshot.mjs';
import { prepareStorageDirectory } from '../src/lib/runtime/storage-directory.mjs';
import { startHeartbeat } from '../src/lib/runtime/wait-watchdog.mjs';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'interrupt-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const logFile = path.join(root, 'solve.log');
  await fs.writeFile(logFile, 'abcdef');
  return logFile;
}

test('concurrent private tails neither overwrite each other nor follow an existing link', async t => {
  const logFile = await fixture(t);
  const previous = logFile + '.interrupted-tail.log';
  const unrelated = logFile + '.unrelated';
  await fs.writeFile(unrelated, 'keep');
  await fs.symlink(unrelated, previous);
  const tails = await Promise.all([2, 3].map(maxBytes => prepareInterruptedLogUpload({ logFile, maxBytes })));
  assert.equal(await fs.readFile(unrelated, 'utf8'), 'keep');
  assert.notEqual(tails[0].logFile, tails[1].logFile);
  for (const [index, tail] of tails.entries()) {
    assert.equal((await fs.stat(tail.logFile)).mode & 0o077, 0);
    assert.ok((await fs.readFile(tail.logFile, 'utf8')).endsWith(index ? 'def' : 'ef'));
  }
});

test('a short tail read resumes at the next byte and unexpected EOF fails closed', async t => {
  const logFile = await fixture(t);
  const partial = stop => ({
    ...fs,
    open: async (name, flags) => {
      if (flags !== 'r') return fs.open(name, flags, 0o600);
      const file = await fs.open(name, flags);
      return { close: () => file.close(), read: (buffer, offset, length, position) => file.read(buffer, offset, position >= stop ? 0 : 1, position) };
    },
  });
  const tail = await prepareInterruptedLogUpload({ logFile, maxBytes: 4, fs: partial(6) });
  assert.ok((await fs.readFile(tail.logFile, 'utf8')).endsWith('cdef'));
  await assert.rejects(prepareInterruptedLogUpload({ logFile, maxBytes: 4, fs: partial(5) }), /short read/i);
});

test('interrupt requires attachment confirmation and removes its temporary tail', async t => {
  const logFile = await fixture(t);
  for (const confirmed of [false, true]) {
    let uploaded;
    const lines = [];
    const interrupt = createInterruptWrapper({
      cleanupContext: { tempDir: path.dirname(logFile), argv: { verbose: true }, prNumber: 7, owner: 'o', repo: 'r' },
      shouldAttachLogs: true,
      getLogFile: () => logFile,
      prepareUpload: () => prepareInterruptedLogUpload({ logFile, maxBytes: 3 }),
      attachLogToGitHub: async options => {
        uploaded = options.logFile;
        return confirmed;
      },
      log: async line => lines.push(line),
    });
    await interrupt('SIGTERM');
    assert.equal(
      lines.some(line => line.includes('log-upload: done')),
      confirmed
    );
    assert.equal(
      lines.some(line => line.includes('upload is unconfirmed')),
      !confirmed
    );
    assert.ok(uploaded);
    await assert.rejects(fs.stat(uploaded), { code: 'ENOENT' });
    assert.equal(await fs.readFile(logFile, 'utf8'), 'abcdef');
  }
});

test('a stalled heartbeat does not queue more probes or emit after stop', async () => {
  const { promise, resolve } = Promise.withResolvers();
  let calls = 0;
  const lines = [];
  const heartbeat = startHeartbeat({
    name: 'upload',
    log: line => lines.push(line),
    describe: () => {
      calls++;
      return promise;
    },
  });
  const beats = [heartbeat.beat(), heartbeat.beat()];
  heartbeat.stop();
  resolve('late');
  await Promise.all(beats);
  assert.equal(calls, 1);
  assert.deepEqual(lines, []);
});

test('storage preparation verifies identity after mkdir races and refuses symlink parents', async t => {
  const logFile = await fixture(t);
  const target = logFile + '.data';
  const pair = await Promise.all([prepareStorageDirectory(target), prepareStorageDirectory(target)]);
  assert.equal(pair[0].identity, pair[1].identity);
  assert.equal(pair.filter(r => r.created).length, 1);
  await fs.symlink(target, target + '-alias');
  await assert.rejects(prepareStorageDirectory(path.join(target + '-alias', 'nested')));
  await assert.rejects(fs.stat(path.join(target, 'nested')), { code: 'ENOENT' });
});
