import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSelectedTests } from '../scripts/run-tests.mjs';
import { gzipSync } from 'node:zlib';
import { checkJobs, partition, shards, verifyArchive, verifyResults } from '../scripts/source-shards.mjs';

const selected = await getSelectedTests({ suite: 'default' });
const parts = partition(selected);
const sha = 'a'.repeat(40);
const receipts = parts.map(({ name, files }) => ({ name, sha, results: files.map(file => ({ file, code: 0 })) }));

test('default discovery preserves the timed baseline, balances slow files and includes new tests exactly once', () => {
  assert.ok(selected.length > 1141);
  assert.deepEqual(parts.flatMap(part => part.files).sort(), selected);
  assert.ok(selected.includes('tests/source-shards-4466.test.mjs'));
  assert.equal(new Set(parts.filter(part => part.files.some(file => /hive-manager-4095|hive-manager-archive-4108|solve-dry-run-4161/u.test(file))).map(part => part.name)).size, 3);
  assert.throws(() => partition([...selected, selected[0]]), /Duplicate/u);
  assert.throws(() => partition(selected.filter(file => file !== 'tests/x-bot.test.mjs')), /Missing baseline/u);
  assert.throws(() => partition(['one'], {}), /Empty/u);
});

test('missing, duplicated, stale, reordered, empty and failed results block publication', () => {
  verifyResults(parts, receipts, sha);
  for (const change of [rows => rows.pop(), rows => rows.push(rows[0]), rows => (rows[0].sha = 'other'), rows => rows[0].results.reverse(), rows => (rows[0].results = []), rows => (rows[0].results[0].code = 1), rows => rows[0].results.pop(), rows => (rows[0].results[1] = rows[0].results[0])]) {
    const rows = globalThis.structuredClone(receipts);
    change(rows);
    assert.throws(() => verifyResults(parts, rows, sha));
  }
});

test('a fork cannot enable integration and a missing, timed out, starved or cancelled job cannot pass', async () => {
  const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/10/merge', SOURCE_RESULT: 'success', INTEGRATION_RESULT: 'skipped', ENABLE_REAL_GITHUB_E2E: 'true' };
  assert.equal(checkJobs(env, 'main'), false);
  const main = { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', INTEGRATION_RESULT: 'success' };
  assert.equal(checkJobs(main, 'main'), true);
  assert.equal(checkJobs({ ...main, ENABLE_REAL_GITHUB_E2E: '', INTEGRATION_RESULT: 'skipped' }, 'main'), false);
  for (const result of [undefined, 'skipped', 'cancelled', 'queued', 'timed_out', 'failure']) {
    for (const key of ['SOURCE_RESULT', 'INTEGRATION_RESULT']) assert.throws(() => checkJobs({ ...main, [key]: result }, 'main'));
  }
  const workflow = await readFile('.github/workflows/release.yml', 'utf8');
  const matrix = workflow.split('\n  source-lanes:\n')[1].split('\n  github-integration:\n')[0];
  assert.ok(matrix.includes('lane: [' + [...shards, 'link', 'network'].join(', ') + ']'));
  assert.match(matrix, /fail-fast: false/u);
  assert.match(matrix, /permissions: \{ contents: read \}/u);
  assert.doesNotMatch(matrix, /secrets\.|continue-on-error|: write/u);
  assert.match(matrix, /workflow-changed/u);
  assert.match(matrix, /persist-credentials: false/u);
  assert.match(workflow, /needs: \[detect-changes, source-lanes, github-integration\]/u);
});

test('the profile records real exits after a false pass line and continues after failure', { timeout: 15000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'shards-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const dir of ['scripts', 'tests']) await mkdir(join(cwd, dir));
  for (const script of ['run-tests', 'source-test-profile', 'source-shards']) await cp('scripts/' + script + '.mjs', join(cwd, 'scripts', script + '.mjs'));
  await writeFile(join(cwd, 'scripts/source-test-baseline.json'), '{}');
  for (let i = 0; i < 9; i++) await writeFile(join(cwd, 'tests', i + '.mjs'), ["console.log('All 1141 selected test file(s) passed.');process.exitCode = 3;", "process.kill(process.pid, 'SIGTERM');", ''][i / 4] ?? '');
  const env = { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: sha, GITHUB_EVENT_PATH: join(cwd, 'event'), GITHUB_OUTPUT: join(cwd, 'out'), GITHUB_ENV: join(cwd, 'env'), LANE: 'unit-1', RECEIPT: join(cwd, 'receipt') };
  await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify({ repository: { default_branch: 'main' } }));
  await assert.rejects(promisify(execFile)(process.execPath, ['scripts/source-test-profile.mjs'], { cwd, env }), error => error.code === 1);
  const receipt = JSON.parse(await readFile(env.RECEIPT, 'utf8'));
  assert.deepEqual(
    receipt.results.map(row => row.code),
    [3, 1, 0]
  );
});

test('a failing dedicated suite records its real nonzero exit before failing the job', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'dedicated-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'scripts'));
  await writeFile(join(cwd, 'scripts/check-network-recovery.sh'), 'echo "# pass 246"\nexit 5\n');
  const env = { ...process.env, LANE: 'network', GITHUB_SHA: sha, RECEIPT: join(cwd, 'network.json') };
  await assert.rejects(promisify(execFile)(process.execPath, [join(process.cwd(), 'scripts/source-shards.mjs')], { cwd, env }), error => error.code === 5);
  const receipt = JSON.parse(await readFile(env.RECEIPT, 'utf8'));
  assert.equal(receipt.results[0].code, 5);
  assert.equal(receipt.sha, sha);
});

test('another runner must retrieve the entire synthetic stream and reject short, oversized and corrupt transfers', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'receipt-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'synthetic.gz');
  await assert.rejects(verifyArchive(path, 4), /ENOENT/);
  for (const data of ['aaa', 'aaaaa', 'abaa']) {
    await writeFile(path, gzipSync(data));
    await assert.rejects(verifyArchive(path, 4), /synthetic stream/);
  }
  await writeFile(path, gzipSync('aaaa'));
  assert.equal(await verifyArchive(path, 4), 4);
});
