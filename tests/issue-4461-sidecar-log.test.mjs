/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveFormalAiSidecarLogs, checkFormalAiSidecarLogging, resolveFormalAiSidecarLogPath, pruneFormalAiSidecarLogs } from '../src/lib/formal-ai/sidecar-logs.mjs';

async function fixture(t, logs) {
  const dir = await mkdtemp(join(tmpdir(), 'hive-sidecar-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const startedAt = '2026-12-28T10:11:12Z';
  const env = { HIVE_MIND_LOG_DIR: dir };
  const run = async (_, args) => (args[0] === 'inspect' ? { stdout: startedAt } : logs);
  return { dir, opts: { containerName: 'test', env, run }, path: resolveFormalAiSidecarLogPath({ startedAt, env }) };
}

test('failed or interrupted log probes cannot certify a successful archive or clean startup', async t => {
  for (const result of [{ code: 1, stdout: 'partial' }, { killed: true, stdout: 'partial' }, { signal: 'SIGTERM', stdout: '' }, {}]) {
    const { opts } = await fixture(t, result);
    assert.equal((await archiveFormalAiSidecarLogs(opts)).archived, false);
    const startup = await checkFormalAiSidecarLogging(opts);
    assert.ok(startup.error);
    assert.equal(startup.failures, null);
  }
});
test('a colliding archive name cannot truncate the last copy or a linked file', async t => {
  const { dir, opts, path } = await fixture(t, { stdout: 'new' });
  const other = join(dir, 'other');
  await writeFile(other, 'prior');
  await symlink(other, path);
  const copy = await archiveFormalAiSidecarLogs(opts);
  assert.equal(await readFile(other, 'utf8'), 'prior');
  assert.equal(copy.archived, true);
  assert.equal(await readFile(copy.path, 'utf8'), 'new');
  assert.equal((await stat(copy.path)).mode & 0o777, 0o600);
});
test('pruning ignores unrelated files and retains the newest completed archive', async t => {
  const { dir, opts } = await fixture(t, { stdout: 'new' });
  const other = join(dir, 'formal-ai-sidecar-z.log');
  await writeFile(other, 'prior');
  const copy = await archiveFormalAiSidecarLogs(opts);
  assert.deepEqual(await pruneFormalAiSidecarLogs({ dir, keep: 1 }), []);
  assert.equal(await readFile(copy.path, 'utf8'), 'new');
});
