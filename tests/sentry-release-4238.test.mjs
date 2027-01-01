/**
 * @hive-mind-test-suite default
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gte } from 'semver';

const script = fileURLToPath(new URL('../scripts/upload-sourcemaps.mjs', import.meta.url));

test('Sentry uses patched glob and excludes ignored source maps both in memory and on disk', { timeout: 5000 }, async t => {
  const sentry = createRequire(createRequire(import.meta.url).resolve('@sentry/node'));
  const plugin = createRequire(sentry.resolve('@sentry/bundler-plugins/package.json'));
  // The plugin relies on Ignore as well as glob(). Exercise its actual callers
  // when upgrading across glob majors for GHSA-w4g8-mp59-hhc3 and GHSA-ph72-6qx5-m2gq.
  const { globFiles } = plugin('./build/cjs/core/glob.js');
  const { createUploadFilter } = plugin('./build/cjs/core/upload-filter.js');
  const root = mkdtempSync(join(tmpdir(), 'sentry-assets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keep = join(root, 'app.js.map');
  const skip = join(root, 'private.js.map');
  const assets = [join(root, '*.map')];
  const ignore = [skip];
  const include = createUploadFilter({ sourcemaps: { assets, ignore } });
  assert.ok(include(keep));
  assert.ok(!include(skip));
  assert.ok(!include(join(root, 'app.js')));
  for (const path of [keep, skip]) writeFileSync(path, '{}');
  assert.deepEqual(await globFiles(assets, { ignore }), [keep]);
  const { version } = plugin('glob/package.json');
  assert.ok(gte(version, '15.0.14'), `Sentry resolves glob ${version}`);
});

test('Sentry uploads the released checkout with the pinned v3 commands', { timeout: 5000 }, t => {
  const root = mkdtempSync(join(tmpdir(), 'sentry-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@link-assistant/hive-mind', version: '2.51.2' }));
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\n[ -z "$REJECT_UPLOAD" ] || [ "$6" != "sourcemaps" ]\n', { mode: 0o755 });
  const calls = join(root, 'calls');
  const env = {
    PATH: [bin, process.env.PATH].join(delimiter),
    CALLS: calls,
    CI: 'true',
    SENTRY_AUTH_TOKEN: 'fixture',
    SENTRY_RELEASE_DIR: root,
    SENTRY_RELEASE_VERSION: '2.51.2',
  };
  const upload = overrides => spawnSync(process.execPath, [script], { env: { ...env, ...overrides }, encoding: 'utf8' });

  assert.equal(upload({ SENTRY_AUTH_TOKEN: '' }).status, 1);
  assert.match(upload({ SENTRY_RELEASE_VERSION: '2.51.3' }).stderr, /differs from the published version/);
  const success = upload();
  assert.equal(success.status, 0, success.stderr);
  const commands = readFileSync(calls, 'utf8').trim().split('\n');
  const prefix = 'exec --yes --package=@sentry/cli@3.8.3 -- sentry-cli ';
  assert.equal(commands.length, 6);
  assert.ok(commands.every(command => command.startsWith(prefix)));
  assert.match(commands[1], /releases new 2\.51\.2 --org deepassistant --project hive-mind$/);
  for (const [index, dir] of ['src', 'tests'].entries()) {
    assert.ok(commands[index + 2].includes(`sourcemaps upload ./${dir} --release 2.51.2`));
    assert.match(commands[index + 2], / --no-sourcemap-reference /, `Sentry must skip guessing maps for untransformed ${dir} sources`);
    assert.ok(commands[index + 2].endsWith(`--url-prefix ~/${dir}`));
  }
  assert.match(commands[5], /releases set-commits 2\.51\.2 --auto /);
  assert.doesNotMatch(success.stdout, /\[run\]/, 'verbose mode is off by default');
  const failed = upload({ REJECT_UPLOAD: '1', HIVE_MIND_CI_VERBOSE: '1' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Sentry source map upload failed/);
  assert.match(failed.stdout, /\[run\] exit 1/);
  assert.doesNotMatch(failed.stdout, /fixture/);
});

test('both release modes report Sentry failures without making Docker publication depend on Sentry', () => {
  const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const sentry = release.match(/^ {2}sentry-source-maps:\n(?:^ {4}.*\n)+/m)?.[0];
  assert.match(sentry ?? '', /needs: \[release, instant-release\]/);
  assert.match(sentry, /needs\.release\.outputs\.published == 'true'.*needs\.instant-release\.outputs\.published == 'true'/);
  assert.doesNotMatch(release, /^ {4}needs: \[[^\n]*sentry-source-maps/m);
  assert.match(release, /^ {6}- sentry-source-maps$/m, 'Pipeline Status must see a failed upload');
});
