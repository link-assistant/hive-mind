/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readdir, rm, symlink, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const execute = promisify(execFile);
const packageName = '@link-assistant/hive-mind';
async function releaseFixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'hive-release-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = path => join(cwd, path);
  await mkdir(file('.changeset'));
  await writeFile(file('package.json'), JSON.stringify({ name: packageName, version: '1.2.3' }));
  await writeFile(file('CHANGELOG.md'), '# Changelog\n');
  await symlink(process.execPath, file('node'));
  await writeFile(file('npx'), '#!/bin/sh\nexit "$FORMAT_EXIT"\n', { mode: 0o700 });
  await writeFile(
    file('npm'),
    `#!${process.execPath}
const fs=require('node:fs');
const write=(path,obj)=>fs.writeFileSync(path,JSON.stringify(obj));
const pkg=JSON.parse(fs.readFileSync('package.json'));
if(process.argv[2]==='version'){
  if(process.env.MODE==='fail')process.exit(42);
  if(process.env.MODE!=='noop')write('package.json',{...pkg,version:'1.2.4'});
} else if(process.argv[2]==='install'){
  if(process.env.MODE==='install-failure')process.exit(43);
  if(process.env.MODE!=='missing-lock')write('package-lock.json',{version:pkg.version,packages:{'':pkg}});
} else process.exit(44);
`,
    { mode: 0o700 }
  );
  const run = (script, env = {}) => execute(process.execPath, [resolve('scripts', script + '.mjs'), '--bump-type', 'patch', '--description', 'Release test'], { cwd, env: { HOME: cwd, PATH: cwd, FORMAT_EXIT: '0', ...env } });
  return { run, file };
}

test('manual changesets must survive formatting before success is announced', async t => {
  const { run, file } = await releaseFixture(t);
  await assert.rejects(run('create-manual-changeset', { FORMAT_EXIT: '7' }), e => e.code === 1 && !e.stdout.includes('formatted successfully'));
  assert.deepEqual(await readdir(file('.changeset')), []);
  assert.match((await run('create-manual-changeset')).stdout, /formatted successfully/u);
});

for (const mode of ['fail', 'noop', 'install-failure', 'missing-lock', 'success']) {
  test('instant release verifies npm version and lockfile for ' + mode, async t => {
    const { run, file } = await releaseFixture(t);
    const pending = run('instant-version-bump', { MODE: mode });
    if (mode === 'success') assert.match((await pending).stdout, /1\.2\.3 -> 1\.2\.4/u);
    else await assert.rejects(pending, e => e.code === 1 && !e.stdout.includes('bump complete'));
    const changelog = await readFile(file('CHANGELOG.md'), 'utf8');
    if (mode !== 'success') assert.equal(changelog, '# Changelog\n');
    if (mode === 'success') assert.match(changelog, /## 1\.2\.4/u);
  });
}

import { versionAndCommit } from '../scripts/lib/version-and-commit.mjs';

const silent = { log() {}, error() {} };
for (const scenario of ['stale-remote', 'missing-commit', 'noop-version', 'changed-source', 'docs-only', 'instant', 'lost-changesets']) {
  test('release evidence for ' + scenario, async () => {
    const head = 'a'.repeat(40),
      next = 'b'.repeat(40),
      committed = 'c'.repeat(40);
    let rebased = false,
      bumped = false,
      created = false,
      pushes = 0;
    const outputs = {};
    const advanced = ['instant', 'lost-changesets'].includes(scenario);
    const version = () => (bumped && scenario !== 'noop-version' ? '1.2.4' : '1.2.3');
    const runner = async (command, args) => {
      let stdout = '';
      if (command === 'node' || command === 'npm') bumped = true;
      else if (args[0] === 'rev-parse') stdout = created ? committed : advanced && (args[1] !== 'HEAD' || rebased) ? next : head;
      else if (args[0] === 'diff') stdout = rebased && scenario === 'changed-source' ? 'src/cli/solve.mjs' : 'README.md';
      else if (args[0] === 'status') stdout = ' M package.json';
      else if (args[0] === 'commit') created = true;
      else if (args[0] === 'diff-tree') stdout = scenario === 'missing-commit' ? '' : 'package.json';
      else if (args[0] === 'show') stdout = JSON.stringify({ version: version() });
      else if (args[0] === 'pull' || args[0] === 'rebase') rebased = true;
      else if (args[0] === 'push' && ++pushes === 1 && ['changed-source', 'docs-only'].includes(scenario)) return { code: 1, stderr: '[rejected] (fetch first)' };
      else if (args[0] === 'ls-remote') stdout = (scenario === 'stale-remote' ? head : committed) + '\trefs/heads/main\n';
      return { code: 0, stdout, stderr: '' };
    };
    const run = () => versionAndCommit({ mode: scenario === 'instant' ? 'instant' : 'changeset', bumpType: 'patch', runner, readVersion: version, countChangesets: () => (advanced ? 0 : 1), output: (key, value) => (outputs[key] = value), logger: silent, sleeper: async () => {} });
    if (['docs-only', 'instant'].includes(scenario)) {
      assert.equal((await run()).versionCommitted, true);
      assert.equal(pushes, scenario === 'instant' ? 1 : 2);
    } else {
      await assert.rejects(run, /release|commit|version|source|remote/iu);
      assert.notEqual(outputs.version_committed, 'true');
      assert.notEqual(outputs.already_released, 'true');
      assert.equal(pushes, ['changed-source', 'stale-remote'].includes(scenario) ? 1 : 0);
    }
  });
}

import { runPublishFlow, publishWithRetry } from '../scripts/publish-to-npm.mjs';
import { countChangesets, githubReleaseExists } from '../src/lib/github/automation/check-release-needed.mjs';

test('release discovery keeps permission errors distinct from a missing changeset folder', () => {
  assert.throws(
    () =>
      countChangesets({
        reader() {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        },
      }),
    /denied/u
  );
});

test('an invalid GitHub result cannot authorize release repair', async () => {
  for (const result of [
    { code: 0, stdout: '' },
    { code: 1, stderr: 'executable not found' },
    { code: 1, stderr: 'Not Found (HTTP 403)' },
    { code: 0, stdout: '{"assets":[{}]}' },
  ]) {
    assert.equal(await githubReleaseExists({ runner: async () => result, version: '1.2.3', repository: 'owner/repo', requiredAsset: result.stdout?.includes('assets') ? 'artifact.tgz' : undefined }), null);
  }
});

for (const scenario of ['advanced', 'denied', 'wrong', 'empty', 'missing-cli']) {
  test('do not publish or confirm npm on ' + scenario, async () => {
    let reads = 0,
      writes = 0;
    const runner = async (cmd, args) => {
      if (cmd === 'git') return { code: 0, stdout: args[0] === 'rev-parse' ? (++reads === 1 ? 'a' : 'b').repeat(40) : '' };
      if (args[0] === 'run') writes++;
      if (scenario === 'denied') return { code: 1, stderr: 'npm error code E403' };
      if (scenario === 'missing-cli') return { code: 1, message: 'spawn ENOENT' };
      return { code: 0, stdout: scenario === 'wrong' ? '1.2.2' : scenario === 'empty' ? '' : '1.2.3' };
    };
    await assert.rejects(() => runPublishFlow({ runner, shouldPull: scenario === 'advanced', version: '1.2.3', output() {}, logger: silent, sleeper: async () => {} }), /registry|npm|head|checkout/iu);
    assert.equal(writes, 0);
  });
}

test('a lost publish reply is reconciled before a second upload', async () => {
  let writes = 0;
  const result = await publishWithRetry({ version: '1.2.3', runner: async (cmd, args) => (args[0] === 'view' ? { code: 0, stdout: '1.2.3' } : (++writes, { code: 1, stderr: 'npm error code ECONNRESET' })), sleeper: async () => {}, logger: silent });
  assert.equal(result.ok, true);
  assert.equal(writes, 1);
});

test('npm setup requires a successful, unambiguous version read before and after installation', async () => {
  const { setupNpm } = await import('../scripts/setup-npm.mjs');
  const logger = { log() {}, error() {} };
  for (const result of [
    { code: 1, stdout: '11.21.3' },
    { code: 0, stdout: '11.5.1-rc.0' },
    { code: 0, stdout: '11.21.3\n12.0.0' },
    { code: 0, stdout: '11.21.3broken' },
    { code: 0, stdout: '' },
  ]) {
    for (const initial of [[], [{ code: 0, stdout: '10.0.0' }, { code: 0 }]]) {
      const calls = [...initial, result];
      await assert.rejects(setupNpm({ runner: async () => calls.shift(), logger }), /npm version probe/u);
      assert.equal(calls.length, 0);
    }
  }
});

test('npm user config is verified and cannot overwrite another file through a symlink', async t => {
  const { sanitizeNpmUserConfig } = await import('../scripts/sanitize-npm-userconfig.mjs');
  const root = await mkdtemp(join(tmpdir(), 'npmrc-4461-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const npmrc = join(root, 'config');
  const target = join(root, 'existing');
  const data = 'always-auth=true\nregistry=https://example.invalid/\n';
  const run = options => sanitizeNpmUserConfig({ env: { NPM_CONFIG_USERCONFIG: npmrc }, logger: { log() {} }, ...options });
  await writeFile(target, data);
  await symlink(target, npmrc);
  assert.throws(() => run(), /regular file/u);
  assert.equal(await readFile(target, 'utf8'), data);
  await rm(npmrc);
  await writeFile(npmrc, data);
  assert.throws(() => run({ writer() {} }), /verification/u);
  assert.equal(run().changed, true);
  assert.equal(await readFile(npmrc, 'utf8'), 'registry=https://example.invalid/\n');
  assert.equal(run().changed, false);
  assert.deepEqual((await readdir(root)).sort(), ['config', 'existing']);
});
