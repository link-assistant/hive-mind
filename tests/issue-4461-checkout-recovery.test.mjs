/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describeConversion, neutralizeCheckoutArtifacts, resolveCheckoutArtifacts, runGit } from '../src/lib/git/checkout-normalization.mjs';

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'clone-status-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await runGit(['init', '-q'], { cwd });
  const file = join(cwd, '.git', 'info', 'attributes');
  await writeFile(file, '# original');
  return { cwd, file };
}

test('Git diagnostics distinguish a missing setting from an unreadable repository', async t => {
  const { cwd } = await fixture(t);
  await writeFile(join(cwd, '.git', 'config'), '[broken');
  const details = await describeConversion({ cwd, paths: ['example'] });
  assert.equal(details.config['core.eol'], '(unavailable)');
  assert.ok(details.failures.some(({ operation }) => operation === 'check-attr'));
});

test('an existing attributes lock prevents partial replacement', async t => {
  const { cwd, file } = await fixture(t);
  await writeFile(file + '.lock', 'another writer');
  await assert.rejects(neutralizeCheckoutArtifacts({ cwd, paths: ['example'] }), { code: 'EEXIST' });
  assert.equal(await readFile(file, 'utf8'), '# original');
  assert.equal(await readFile(file + '.lock', 'utf8'), 'another writer');
});

for (const concurrent of [false, true])
  test('failed post-check preserves ' + (concurrent ? 'concurrent edits' : 'the original attributes'), async t => {
    const { cwd, file } = await fixture(t);
    const entries = [{ code: ' M', path: 'example' }];
    let calls = 0;
    async function classify() {
      if (!calls++) return { artifacts: entries, entries, changes: [] };
      assert.match(await readFile(file, 'utf8'), /example/);
      if (concurrent) await writeFile(file, 'newer');
      throw new Error('status failed');
    }
    await assert.rejects(resolveCheckoutArtifacts({ cwd }, { classify }), concurrent ? /restore/ : /status failed/);
    assert.equal(await readFile(file, 'utf8'), concurrent ? 'newer' : '# original');
  });

test('a failed check removes a new file and a bad existing file is never rewritten', async t => {
  const { cwd, file } = await fixture(t);
  await rm(file);
  const entries = [{ code: ' M', path: 'example' }];
  let calls = 0;
  const classify = async () => {
    if (!calls++) return { entries, artifacts: entries, changes: [] };
    throw new Error('status failed');
  };
  await assert.rejects(resolveCheckoutArtifacts({ cwd }, { classify }), /status failed/);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const bad = Buffer.from([0xff]);
  await writeFile(file, bad);
  await assert.rejects(neutralizeCheckoutArtifacts({ cwd, paths: ['example'] }), /UTF-8/);
  assert.deepEqual(await readFile(file), bad);
  await assert.rejects(readFile(file + '.lock'), { code: 'ENOENT' });
});
