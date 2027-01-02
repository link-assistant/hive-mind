/**
 * @hive-mind-test-suite default
 *
 * Regression coverage for issue #2082, finding F1.
 *
 * `scripts/helm-release.mjs` ran every git command as a bare `await $\`...\``.
 * command-stream's `$` resolves with `.code` instead of throwing, so the
 * wrapping try/catch was decorative: `git checkout gh-pages` aborted on a dirty
 * tree, execution continued on main, `git push origin gh-pages` reported
 * "Everything up-to-date", and the script printed "released successfully!" and
 * exited 0. The public Helm repository stayed frozen at 0.38.8 (2025-12-11)
 * while CI stayed green for ~7 months.
 *
 * These tests pin the three properties that make that failure impossible:
 *   1. a failing command aborts the release (restored `set -e` semantics);
 *   2. the release never switches branches in the dirty release checkout;
 *   3. the published index is verified to contain the released version.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { CommandFailedError, runStrict } from '../src/lib/ci/run-command.mjs';
import { parseChartName, releaseHelmChart, updateChartVersion } from '../scripts/lib/helm-release.mjs';

// --- runStrict restores `set -e` semantics -------------------------------

{
  const ok = await runStrict('true', [], { runner: async () => ({ code: 0, stdout: '', stderr: '' }) });
  assert.equal(ok.code, 0, 'runStrict resolves on exit 0');

  await assert.rejects(
    () => runStrict('git', ['checkout', 'gh-pages'], { runner: async () => ({ code: 1, stdout: '', stderr: 'Aborting' }) }),
    error => {
      assert.ok(error instanceof CommandFailedError, 'a non-zero exit throws CommandFailedError');
      assert.equal(error.code, 1);
      assert.match(error.message, /git checkout gh-pages/, 'the error names the failing command');
      return true;
    },
    'runStrict must throw on a non-zero exit code — this is the guarantee command-stream lacks'
  );
}

// --- Chart.yaml helpers ---------------------------------------------------

{
  const chart = 'apiVersion: v2\nname: hive-mind\nversion: 0.38.8\nappVersion: "0.38.8"\n';
  assert.equal(parseChartName(chart), 'hive-mind');
  const updated = updateChartVersion(chart, '2.8.3');
  assert.match(updated, /^version: 2\.8\.3$/m);
  assert.match(updated, /^appVersion: "2\.8\.3"$/m);
}

// --- Test harness ---------------------------------------------------------

const CHART_YAML = 'apiVersion: v2\nname: hive-mind\nversion: 0.38.8\nappVersion: "0.38.8"\n';

/**
 * Build a fake filesystem plus a recording runner.
 * @param {{fail?: (command: string, args: string[]) => boolean, indexVersions?: string[]}} [options]
 */
function createHarness({ fail = () => false, indexVersions = ['2.8.3'] } = {}) {
  const files = new Map([['helm/hive-mind/Chart.yaml', CHART_YAML]]);
  const calls = [];

  const fs = {
    readFileSync: path => {
      if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
      return files.get(path);
    },
    writeFileSync: (path, content) => files.set(path, content),
    existsSync: path => files.has(path),
    lstatSync: path => {
      if (!files.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
    copyFileSync: (from, to) => files.set(to, files.get(from) ?? ''),
    mkdirSync: () => {},
    rmSync: () => {},
  };

  const runner = async (command, args = []) => {
    calls.push([command, ...args].join(' '));
    if (fail(command, args)) {
      return { code: 1, stdout: '', stderr: 'simulated failure' };
    }
    // `helm package` writes the chart archive.
    if (command === 'helm' && args[0] === 'package') {
      files.set('.helm-packages/hive-mind-2.8.3.tgz', 'archive');
    }
    if (command === 'helm' && args[0] === 'repo') {
      const digest = createHash('sha256').update('archive').digest('hex');
      const entries = indexVersions.map(version => ({ version, digest, urls: ['https://link-assistant.github.io/hive-mind/hive-mind-' + version + '.tgz'] }));
      files.set('.helm-gh-pages/index.yaml', JSON.stringify({ entries: { 'hive-mind': entries } }));
    }
    if (args.includes('ls-remote')) return { code: 0, stdout: 'a'.repeat(40) + '\trefs/heads/gh-pages\n' };
    if (args.includes('show')) return { code: 0, stdout: files.get('.helm-gh-pages/index.yaml') };
    if (args.includes('rev-parse') || args.includes('hash-object')) return { code: 0, stdout: 'a'.repeat(40) };
    if (args.includes('diff')) return { code: 1, stdout: '' };
    return { code: 0, stdout: '', stderr: '' };
  };

  return { files, calls, fs, runner, logger: { log() {}, error() {} } };
}

const release = (harness, overrides = {}) =>
  releaseHelmChart({
    version: '2.8.3',
    helmRepoUrl: 'https://link-assistant.github.io/hive-mind',
    githubActor: 'github-actions',
    fs: harness.fs,
    runner: harness.runner,
    logger: harness.logger,
    ...overrides,
  });

// --- 1. A failing command aborts the release ------------------------------

{
  // The exact production failure: the gh-pages checkout fails.
  const harness = createHarness({ fail: (command, args) => command === 'git' && args.includes('worktree') && args.includes('add') });

  await assert.rejects(
    () => release(harness),
    error => error instanceof CommandFailedError,
    'a failing git command must abort the release instead of falling through to "released successfully"'
  );
}

{
  // A failing push must not be reported as a successful release.
  const harness = createHarness({ fail: (command, args) => command === 'git' && args.includes('push') });
  await assert.rejects(() => release(harness), CommandFailedError, 'a failing push must abort the release');
}

{
  // `helm lint` failing must abort before anything is published.
  const harness = createHarness({ fail: command => command === 'helm' });
  await assert.rejects(() => release(harness), CommandFailedError, 'a failing helm command must abort the release');
  assert.ok(!harness.calls.some(call => call.includes('push')), 'nothing is pushed after a lint failure');
}

// --- 2. The release never switches branches in the release checkout -------

{
  const harness = createHarness();
  await release(harness);

  const branchSwitches = harness.calls.filter(call => /^git checkout(?! --orphan)/.test(call));
  assert.deepEqual(branchSwitches, [], 'the release must not `git checkout` in the dirty release tree — this is what aborted in production');

  assert.ok(
    harness.calls.some(call => call.startsWith('git worktree add')),
    'gh-pages is published from an isolated worktree'
  );
  assert.ok(
    harness.calls.some(call => call.startsWith('git worktree remove')),
    'the worktree is cleaned up'
  );
}

// --- 3. The published index is verified ------------------------------------

{
  const harness = createHarness({ indexVersions: ['0.38.8'] }); // push "succeeded" but the version is absent
  await assert.rejects(
    () => release(harness),
    error => {
      assert.match(error.message, /2\.8\.3/, 'the verification error names the missing version');
      return true;
    },
    'a push that does not land the new version must fail the job, not report success'
  );
}

{
  const harness = createHarness({ indexVersions: ['0.38.8', '2.8.3'] });
  const result = await release(harness);
  assert.equal(result.version, '2.8.3');
  assert.equal(result.published, true, 'a release that lands in the index reports success');
}

// --- 4. The chart archive is placed next to index.yaml --------------------

{
  const harness = createHarness();
  await release(harness);
  const indexCall = harness.calls.find(call => call.startsWith('helm repo index'));
  assert.ok(indexCall, 'the repository index is regenerated');
  assert.ok(harness.files.has('.helm-gh-pages/hive-mind-2.8.3.tgz'), 'the .tgz is copied next to index.yaml so its download URL resolves (production emitted a .helm-packages/ URL)');
}

console.log('helm-release-2082.test.mjs: all assertions passed');

test('Helm release stops on ambiguous branch probes and never removes an unowned worktree', async () => {
  for (const step of ['ls-remote', 'worktree', 'commit', 'remove']) {
    const harness = createHarness({ fail: (cmd, args) => cmd === 'git' && args.includes(step) });
    await assert.rejects(release(harness), CommandFailedError, step);
    if (step === 'ls-remote' || step === 'worktree') assert.ok(!harness.calls.some(call => call.includes('worktree remove') || call.includes('commit-tree')));
    if (step !== 'remove') assert.ok(!harness.calls.some(call => call.includes('push')));
  }
});

test('Helm release refuses stale archives, mismatched chart identity, digest or remote commit', async () => {
  for (const condition of ['symlink', 'stale', 'chart', 'digest', 'remote', 'partial']) {
    const harness = createHarness();
    if (condition === 'symlink') harness.fs.lstatSync = () => ({ isFile: () => false });
    if (condition === 'stale') harness.files.set('.helm-packages/hive-mind-2.8.3.tgz', 'stale');
    const run = harness.runner;
    harness.runner = async (cmd, args) => {
      const result = await run(cmd, args);
      if (args.includes('show') && condition === 'chart') result.stdout = result.stdout.replace('hive-mind', 'another');
      if (args.includes('show') && condition === 'digest') result.stdout = result.stdout.replace(/"digest":"/u, '"digest":"stale');
      if (args.includes('rev-parse') && args.includes('FETCH_HEAD') && condition === 'remote') result.stdout = 'b'.repeat(40);
      if (args.includes('ls-remote') && condition === 'partial') result.stdout = '';
      return result;
    };
    await assert.rejects(release(harness), undefined, condition);
  }
});

test('Helm chart metadata cannot consume another field as the name or skip a missing version key', () => {
  for (const yaml of ['name:\nversion: 1.0.0', 'name: ../other', 'name: hive\nname: mind']) assert.throws(() => parseChartName(yaml));
  for (const field of ['version', 'appVersion']) assert.throws(() => updateChartVersion(CHART_YAML.replace(field + ':', 'absent:'), '2.8.3'));
  assert.throws(() => updateChartVersion(CHART_YAML, '../bad'));
});

test('local Helm publication creates a missing branch and verifies an unchanged second upload', { timeout: 15000 }, async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdtemp, rm, writeFile, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const cwd = await mkdtemp(join(tmpdir(), 'helm-4461-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const env = { ...process.env, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') && key !== 'GIT_CONFIG_NOSYSTEM') delete env[key];
  const git = (...args) => promisify(execFile)('git', args, { cwd, env });
  await git('init', '--initial-branch=main');
  await git('init', '--bare', 'remote.git');
  await git('remote', 'add', 'origin', join(cwd, 'remote.git'));
  const chartDir = join(cwd, 'chart');
  const packageDir = join(cwd, 'output');
  const worktreeDir = join(cwd, 'site');
  await mkdir(chartDir);
  await writeFile(join(chartDir, 'Chart.yaml'), CHART_YAML);
  const helmRepoUrl = 'https://example.invalid/charts';
  const archive = 'hive-mind-2.8.3.tgz';
  const digest = createHash('sha256').update('archive').digest('hex');
  const runner = async (command, args) => {
    if (command === 'git') {
      try {
        return { code: 0, ...(await git(...args)) };
      } catch (error) {
        return error;
      }
    }
    assert.equal(command, 'helm');
    if (args[0] === 'package') await writeFile(join(packageDir, archive), 'archive');
    if (args[0] === 'repo') await writeFile(join(worktreeDir, 'index.yaml'), `entries:\n  hive-mind:\n  - version: 2.8.3\n    digest: ${digest}\n    urls: [${helmRepoUrl}/${archive}]\n`);
    return { code: 0, stdout: '', stderr: '' };
  };
  let previous;
  for (let i = 0; i < 2; i++) {
    const result = await releaseHelmChart({ version: '2.8.3', githubActor: 'fixture', helmRepoUrl, chartDir, packageDir, worktreeDir, runner, logger: { log() {} } });
    assert.equal(result.published, true);
    const remote = await git('ls-remote', 'origin', 'refs/heads/gh-pages');
    assert.match(remote.stdout, /refs\/heads\/gh-pages/u);
    if (previous) assert.equal(remote.stdout, previous);
    previous = remote.stdout;
    await rm(join(packageDir, archive));
  }
});

test('the chart structure check rejects duplicates, empty values and comments in place of values', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdtemp, rm, writeFile, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const cwd = await mkdtemp(join(tmpdir(), 'chart-4461-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const folder = join(cwd, 'helm', 'hive-mind');
  await mkdir(folder, { recursive: true });
  const run = async data => {
    await writeFile(join(folder, 'Chart.yaml'), data);
    return promisify(execFile)('bash', [resolve('scripts/verify-chart-yaml.sh')], { cwd });
  };
  await run(CHART_YAML);
  for (const field of ['name', 'version', 'appVersion']) {
    for (const bad of ['', '""', '# absent']) await assert.rejects(run(CHART_YAML.replace(new RegExp('^' + field + ':.*', 'm'), field + ': ' + bad)));
    await assert.rejects(run(CHART_YAML + field + ': duplicate\n'));
  }
});

test('recovery reuses a verified chart after interruption and rejects corrupt or orphaned receipts', async () => {
  const h = createHarness();
  await release(h);
  const archive = 'hive-mind-2.8.3.tgz';
  const recover = () => {
    h.files.delete('.helm-packages/' + archive);
    return release(h);
  };
  await recover();
  h.files.set('.helm-gh-pages/' + archive, 'different');
  await assert.rejects(recover(), /verification failed/);
  h.files.delete('.helm-gh-pages/' + archive);
  await assert.rejects(recover(), /missing package/);
  assert.equal(h.calls.filter(line => line.includes(' push ')).length, 1);
});
