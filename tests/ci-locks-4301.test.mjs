/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('image and bot-state builds repair the published yanked Serde locks', () => {
  for (const file of ['Dockerfile', 'Dockerfile.dind', 'coolify/Dockerfile']) {
    const builder = read(file).split(' AS link-cli-builder\n')[1].split('\nFROM ')[0];
    assert.match(builder, /apt-get install .*curl/);
    assert.match(builder, /COPY scripts\/install-image-crate.sh \/tmp\/install-image-crate.sh/);
    assert.ok(builder.includes('RUN sh /tmp/install-image-crate.sh link-cli "${LINK_CLI_VERSION}"'));
  }
  assert.ok(read('scripts/check-bot-state-with-link-cli.sh').includes('sh scripts/install-image-crate.sh link-cli "$version"'));
  assert.doesNotMatch(read('experiments/issue-3785/native-codex/transaction-dependencies/Cargo.lock'), /name = "serde(?:_core|_derive)?"\nversion = "1\.0\.229"/);
  execFileSync('sh', [new URL('../experiments/issue-4238/probe-formal-ai-image-lock.sh', import.meta.url).pathname]);
});

test('nested audit fails on inventory errors and a missing checkout after a clean report', t => {
  const script = read('.github/workflows/security.yml').split('Audit every other committed npm lockfile')[1].split('run: |\n')[1].split('\n\n')[0];
  const cwd = mkdtempSync(join(tmpdir(), 'nested-audit-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: cwd + ':' + process.env.PATH, RUNNER_TEMP: cwd };
  const run = () => spawnSync('bash', ['-e', '-c', script], { cwd, env, encoding: 'utf8' }).status;
  writeFileSync(join(cwd, 'npm'), '#!/bin/sh\necho \'{"vulnerabilities":{}}\'\n', { mode: 0o755 });
  mkdirSync(join(cwd, 'scripts'));
  writeFileSync(join(cwd, 'scripts/check-npm-audit.mjs'), read('scripts/check-npm-audit.mjs'));
  assert.notEqual(run(), 0, 'git ls-files failed');
  execFileSync('git', ['init', '-q'], { cwd });
  for (const dir of ['a', 'b\nspace']) {
    mkdirSync(join(cwd, dir));
    writeFileSync(join(cwd, dir, 'package-lock.json'), '{}');
  }
  execFileSync('git', ['add', '--', 'a', 'b\nspace'], { cwd });
  assert.equal(run(), 0);
  rmSync(join(cwd, 'b\nspace'), { recursive: true });
  assert.notEqual(run(), 0, 'a previous report must not stand in for the missing lock');
});

test('all npm locks avoid semver versions affected by GHSA-rfgr-cjwv-66j6', async () => {
  const { satisfies } = await import('semver');
  const locks = execFileSync('git', ['ls-files', '-z', '--', '*package-lock.json'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(locks.includes('package-lock.json'));
  for (const lock of locks) {
    for (const [path, entry] of Object.entries(JSON.parse(read(lock)).packages)) {
      if (path.endsWith('node_modules/semver')) assert.ok(!satisfies(entry.version, '>=7.0.0 <7.8.6'), `${lock} ${path} ${entry.version}`);
    }
  }
});
