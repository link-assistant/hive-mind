// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { USE_M_PACKAGE_VERSIONS } from '../src/lib/runtime/modules/use-with-retry.mjs';
import { USE_M_BOOTSTRAP_URL, USE_M_BOOTSTRAP_FALLBACK_URL } from '../src/lib/runtime/modules/use-m-bootstrap.mjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const manifest = require('../package.json');
const lock = require('../package-lock.json');

test('all loader pins are production dependencies', () => {
  const version = manifest.dependencies['use-m'];
  for (const url of [USE_M_BOOTSTRAP_URL, USE_M_BOOTSTRAP_FALLBACK_URL]) assert.ok(url.endsWith(`use-m@${version}/use.js`));
  for (const [name, pin] of Object.entries({ ...USE_M_PACKAGE_VERSIONS, 'use-m': version })) {
    assert.equal(manifest.dependencies[name], pin);
    assert.equal(lock.packages[`node_modules/${name}`].version, pin);
    assert.ok(!lock.packages[`node_modules/${name}`].dev);
  }
});

test('real solve reaches help and URL validation offline', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'solve-offline-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL('../src/cli/solve.mjs', import.meta.url));
  // Block loader fetches on all supported Node releases, even when the
  // permission model does not yet support network restrictions.
  const deny = 'globalThis.fetch = () => { console.error("unexpected fetch"); process.exit(99) }';
  const permissions = process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '--allow-child-process', '--allow-addons', '--allow-worker'] : [];
  const probe = (...args) => spawnSync(process.execPath, [...permissions, '--import', `data:text/javascript,${encodeURIComponent(deny)}`, cli, ...args], { cwd, env: { HOME: cwd, PATH: process.env.PATH, npm_config_offline: 'true', npm_config_prefix: cwd }, encoding: 'utf8', timeout: 30000 });
  const help = probe('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout + help.stderr, /Usage: solve/);
  const invalid = probe('not-an-issue-url', '--only-prepare-command', '--no-tool-update');
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stdout + invalid.stderr, /Invalid GitHub URL/);
});
