/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShutdownManager } from '../src/lib/cli/hive/shutdown.mjs';
import { LenvReader } from '../src/lib/config/lenv-reader.mjs';
import { LinksNotationManager } from '../src/lib/config/lino.mjs';
import { classifyCloneError } from '../src/lib/cli/solve/clone-errors.mjs';
import { checkReplacementRepositoryBranchSafety } from '../src/lib/cli/solve/repository-safety.mjs';
import { generateMinimalRestartPrompt, generateFullRestartPrompt } from '../src/lib/cli/solve/minimal-restart-prompt.mjs';
import { measureDirectorySize } from '../src/lib/cli/solve/disk-diagnostics.mjs';
import { isENOSPC } from '../src/lib.mjs';

test('failed worker shutdown drains peers and reports failure', async () => {
  const events = [];
  const issueQueue = {
    stop() {},
    getStats: () => ({ processing: 1 }),
    workers: [
      Promise.reject(new Error('refused')),
      new Promise(resolve =>
        setImmediate(() => {
          events.push('drained');
          resolve();
        })
      ),
    ],
  };
  const mgr = createShutdownManager({ issueQueue, activeSolveChildren: new Set(), log: async () => {}, safeExit: async code => events.push(code), cleanErrorMessage: e => e.message, reportError: () => {} });
  await mgr.gracefulShutdown('interrupt');
  assert.deepEqual(events, ['drained', 1]);
});

test('missing configuration stays optional, inaccessible files fail closed and cache writes survive readers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'config-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const cache = new LinksNotationManager();
  cache.cacheDir = dir;
  const reader = new LenvReader();
  assert.equal(await reader.shouldUseLenv(join(dir, 'missing')), false);
  assert.equal(await cache.loadFromCache('missing'), null);
  await writeFile(join(dir, 'file'), '');
  const bad = join(dir, 'file', 'child');
  for (const probe of [() => reader.shouldUseLenv(bad), () => cache.loadFromCache('file/child'), () => cache.cacheExists('file/child')]) await assert.rejects(probe, { code: 'ENOTDIR' });
  await cache.saveToCache('ok', ['one', 'two']);
  assert.deepEqual((await cache.loadFromCache('ok')).stringValues, ['one', 'two']);
});

test('replacement safety requires a complete ref and count receipt', async () => {
  const ref = 'replacement/main ' + 'a'.repeat(40);
  for (const [refs, count, extra = {}, safe = false] of [
    ['', '0'],
    [ref + '\ntruncated', '0'],
    [ref, '0 warning'],
    [ref, '-1'],
    [ref, '0', { signal: 'SIGKILL' }],
    [ref, '0', { success: false }],
    [ref, '0', {}, true],
  ]) {
    const $ = () => async strings => ({ code: 0, stdout: strings[0].includes('for-each-ref') ? refs : count, ...extra });
    const result = await checkReplacementRepositoryBranchSafety({ $, owner: 'owner', repo: 'repo', existingRepository: 'other/repo' });
    assert.equal(result.safeToDelete, safe, result.safetyCheckDescription);
    if (!safe) assert.match(result.safetyCheckDescription, /could not prove/);
  }
});

test('restart prompts reject missing status and failed diff receipts', async () => {
  for (const failure of [{ code: 1 }, { code: 0, signal: 'SIGTERM' }, { code: 0, error: 'denied' }, { code: null }]) {
    const $ = () => async strings => ({ stdout: '', code: 0, ...(strings[0].includes('diff') ? failure : {}) });
    await assert.rejects(generateMinimalRestartPrompt('.', $), /git diff/i);
    await assert.rejects(generateFullRestartPrompt('issue', '', 1, [], '.', $), /git diff/i);
  }
});
test('a write denial is not evidence of a full disk', () => {
  const message = 'error: unable to write file example: Permission denied';
  assert.equal(isENOSPC(message), false);
  assert.equal(classifyCloneError(message).type, 'PERMISSION');
  assert.equal(classifyCloneError('error: unable to write file example: No space left on device').type, 'ENOSPC');
});
test('failed du cannot substitute inode size for directory contents', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'du-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const unavailable = async () => null;
  assert.equal(await measureDirectorySize(dir, unavailable), null);
  await writeFile(join(dir, 'file'), 'ab');
  assert.equal(await measureDirectorySize(join(dir, 'file'), unavailable), 2);
});
