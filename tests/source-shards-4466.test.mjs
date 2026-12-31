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

test('feedback evidence requires a zero exit even when the dry run printed the expected prompt', async t => {
  const { verifyFeedback } = await import('./test-feedback-lines-integration.mjs');
  const cwd = await mkdtemp(join(tmpdir(), 'feedback-proof-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const report = join(cwd, 'status');
  const prompt = 'Issue to solve: private-content\nNew comments on the pull request: 2';
  const run = code => promisify(execFile)(process.execPath, ['-e', 'console.log(process.argv[1]); process.exitCode = ' + code, prompt]);
  await assert.rejects(
    verifyFeedback(() => run(7), report),
    error => error.message.includes('exit 7') && !error.message.includes('private-content')
  );
  await assert.rejects(
    verifyFeedback(async () => ({ stdout: prompt.replace(': 2', ': 3'), stderr: '' }), report),
    /feedback count/
  );
  await verifyFeedback(() => run(0), report);
  const receipt = await readFile(report, 'utf8');
  assert.doesNotMatch(receipt, /private-content/);
  assert.deepEqual(JSON.parse(receipt), { exit: 0, newComments: 2 });
});

test('the configured integration lane records every discovered exit and rejects skipped or missing fixtures', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'integration-proof-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'tests'));
  const files = ['tests/test-ci-cd-templates-inventory.mjs', 'tests/test-feedback-lines-integration.mjs', 'tests/z-new.mjs'];
  for (const [index, file] of files.entries()) await writeFile(join(cwd, file), '// @hive-mind-test-suite github-integration\nprocess.exitCode = ' + (index === 1 ? 7 : 0));
  const name = 'github-integration';
  const args = [join(process.cwd(), 'scripts/run-tests.mjs'), '--suite', name, '--source-shard', name, '--continue-on-failure'];
  const env = { ...process.env, ENABLE_REAL_GITHUB_E2E: 'true', GITHUB_SHA: sha, RECEIPT: join(cwd, 'results.json') };
  const run = () => promisify(execFile)(process.execPath, args, { cwd, env });
  await assert.rejects(run(), error => error.code === 1);
  const receipt = JSON.parse(await readFile(env.RECEIPT, 'utf8'));
  assert.deepEqual(
    receipt.results.map(row => row.code),
    [0, 7, 0]
  );
  assert.throws(() => verifyResults([{ name, files }], [receipt], sha), /unsuccessful/);
  await writeFile(join(cwd, files[1]), '// @hive-mind-test-suite github-integration\n');
  env.RECEIPT = join(cwd, 'success.json');
  await run();
  const success = JSON.parse(await readFile(env.RECEIPT, 'utf8'));
  verifyResults([{ name, files }], [success], sha);
  env.RECEIPT = join(cwd, 'missing.json');
  env.ENABLE_REAL_GITHUB_E2E = 'false';
  await assert.rejects(run(), /integration disabled/);
  env.ENABLE_REAL_GITHUB_E2E = 'true';
  await rm(join(cwd, files[1]));
  await assert.rejects(run(), /Missing GitHub integration/);
});

test('the aggregate requires integration receipts on enabled main and refuses them on a PR', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'aggregate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const results = join(directory, 'results');
  await mkdir(results);
  const env = { ...process.env, RESULTS: results, GITHUB_EVENT_PATH: join(directory, 'event.json'), GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', SOURCE_RESULT: 'success', INTEGRATION_RESULT: 'success', ENABLE_REAL_GITHUB_E2E: 'true', GITHUB_SHA: sha };
  await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify({ repository: { default_branch: 'main' } }));
  for (const receipt of [...receipts, ...['link', 'network'].map(name => ({ name, sha, results: [{ file: name, code: 0 }] }))]) await writeFile(join(results, receipt.name + '.json'), JSON.stringify(receipt));
  const verify = () => promisify(execFile)(process.execPath, ['scripts/source-shards.mjs', 'verify'], { env });
  await assert.rejects(verify(), /Missing results: github-integration/);
  const name = 'github-integration';
  const integration = await getSelectedTests({ suite: name });
  const receipt = { name, sha, results: integration.map(file => ({ file, code: 0 })) };
  const path = join(results, name + '.json');
  await writeFile(path, JSON.stringify({ ...receipt, results: receipt.results.slice(1) }));
  await assert.rejects(verify(), /incomplete receipt: github-integration/);
  await writeFile(path, JSON.stringify(receipt));
  // The next required input after every exit is the synthetic archive.
  await assert.rejects(verify(), /ENOENT.*synthetic-513MiB/);
  Object.assign(env, { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/20/merge', INTEGRATION_RESULT: 'skipped' });
  await assert.rejects(verify(), /Unexpected or incomplete receipt: github-integration/);
});
