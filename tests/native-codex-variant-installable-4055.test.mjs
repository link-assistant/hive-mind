/** @hive-mind-test-suite default */
// Issue #4055 (F9): 2.40.2 published its main package while npm was still
// processing the 120 MB linux-arm64 native Codex variant (uploaded 22:09:06,
// resolvable 22:24:48). Docker Publish (linux/arm64) installed 2.40.2 at
// 22:24:07, Bun skipped the unresolvable optional dependency without an error,
// and install-native-codex.mjs refused, so no 2.40.2 image was published.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { checkInstallable, pinnedVariantSpecs, waitUntilInstallable } from '../scripts/lib/npm-installable.mjs';

const NAME = '@link-assistant/hive-mind';
const VERSION = '2.40.2';
const X64 = `${NAME}@${VERSION}-native-codex-linux-x64`;
const ARM64 = `${NAME}@${VERSION}-native-codex-linux-arm64`;
const quiet = { log() {}, error() {} };

/** A registry clock: each spec becomes resolvable `visibleAfterMs` after the start. */
function registry(visibleAfterMs) {
  let now = 0;
  const views = [];
  const runner = async (command, args, options) => {
    views.push({ args, options });
    const spec = args[1];
    if (!(spec in visibleAfterMs) || now < visibleAfterMs[spec]) return { code: 1, stdout: '', stderr: 'npm error code E404' };
    return { code: 0, stdout: JSON.stringify({ version: spec.split('@').at(-1), 'dist.tarball': `https://registry.npmjs.org/${spec}.tgz` }) };
  };
  const fetcher = async () => ({ ok: true, status: 200 });
  const sleeper = async ms => {
    now += ms;
  };
  return { runner, fetcher, sleeper, views, elapsed: () => now };
}

// From the 2.40.2 Release job and `npm view @link-assistant/hive-mind time`:
// the wait starts at the arm64 upload (22:09:06); x64 is live at 22:16:15 and
// arm64 at 22:24:48.
const RELEASE_2_40_2 = { [X64]: (7 * 60 + 9) * 1000, [ARM64]: (15 * 60 + 42) * 1000 };

test('previously published 2.40.2 needs both historical tarballs', async () => {
  const npm = registry(RELEASE_2_40_2);
  assert.deepEqual(await waitUntilInstallable([X64, ARM64], { ...npm, attempts: 40, delayMs: 10000, maxDelayMs: 60000, logger: quiet }), []);
  assert.ok(npm.elapsed() >= RELEASE_2_40_2[ARM64], 'no return before arm64 is resolvable');
  assert.ok(npm.elapsed() < RELEASE_2_40_2[ARM64] + 60000, 'it returns at the first check after arm64 lands');
  assert.ok(
    npm.views.every(view => view.options.quiet === true),
    'probes are quiet by default'
  );
});

test('before the fix the main package was published while arm64 was still unresolvable', async () => {
  // The old order: publish the variants, then the main package right away.
  const npm = registry(RELEASE_2_40_2);
  assert.equal((await checkInstallable(ARM64, npm)).installable, false);
});

test('waitUntilInstallable backs off exponentially and reports what is still missing', async () => {
  const npm = registry({});
  const delays = [];
  const missing = await waitUntilInstallable([ARM64], { ...npm, sleeper: async ms => delays.push(ms), attempts: 5, delayMs: 1000, maxDelayMs: 4000, logger: quiet });
  assert.deepEqual(missing, [ARM64]);
  assert.deepEqual(delays, [1000, 2000, 4000, 4000]);
});

test('a visible version whose tarball is not served yet is not installable (issue #2404)', async () => {
  const runner = async () => ({ code: 0, stdout: JSON.stringify({ version: ARM64.split('@').at(-1), 'dist.tarball': 'https://registry.npmjs.org/x.tgz' }) });
  assert.deepEqual(await checkInstallable(ARM64, { runner, fetcher: async () => ({ ok: false, status: 404 }) }), { installable: false, detail: 'tarball https://registry.npmjs.org/x.tgz → HTTP 404' });
  assert.equal((await checkInstallable(ARM64, { runner, fetcher: async () => Promise.reject(new Error('ECONNRESET')) })).installable, false);
});

test('Docker jobs wait for exactly the variants a release pins', () => {
  // `npm view @link-assistant/hive-mind@2.40.2 optionalDependencies --json`
  const pinned = {
    '@link-assistant/hive-mind-native-codex-linux-arm64': `npm:${ARM64}`,
    '@link-assistant/hive-mind-native-codex-linux-x64': `npm:${X64}`,
  };
  assert.deepEqual(pinnedVariantSpecs(NAME, pinned), [ARM64, X64]);
  assert.deepEqual(pinnedVariantSpecs(NAME, null), []);
  assert.deepEqual(pinnedVariantSpecs(NAME, { other: 'npm:other@1.0.0', ranged: `npm:${NAME}@^2.0.0`, injected: `npm:${NAME}@1.0.0 --registry=x` }), []);
});

test('wait-for-npm checks the pinned variants', () => {
  const script = readFileSync(new URL('../scripts/wait-for-npm.mjs', import.meta.url), 'utf8');
  assert.match(script, /pinnedVariantSpecs\(PACKAGE_NAME, optionalDependencies\)/);
  assert.match(script, /waitUntilInstallable\(variants, options\)/);
});

test('variant discovery requires a matching registry response even for a package without optional dependencies', async () => {
  const { readOptionalDependencies } = await import('../scripts/lib/npm-installable.mjs');
  for (const result of [
    { code: 1, stdout: '{}' },
    { code: 0, stdout: '' },
    { code: 0, stdout: '{}' },
    { code: 0, stdout: '"9.9.9"' },
    { code: 0, stdout: JSON.stringify({ version: VERSION, optionalDependencies: [] }) },
  ]) {
    assert.throws(() => readOptionalDependencies(result, VERSION), /metadata/u);
  }
  assert.deepEqual(readOptionalDependencies({ code: 0, stdout: JSON.stringify(VERSION) }, VERSION), {});
  const pinned = { arm: 'npm:' + ARM64 };
  assert.deepEqual(readOptionalDependencies({ code: 0, stdout: JSON.stringify({ version: VERSION, optionalDependencies: pinned }) }, VERSION), pinned);
});

test('a HEAD for an unrelated version cannot satisfy the tarball check', async () => {
  let gets = 0;
  const result = await checkInstallable(ARM64, {
    runner: async () => ({ code: 0, stdout: JSON.stringify({ version: VERSION, 'dist.tarball': 'https://registry.npmjs.org/x.tgz' }) }),
    fetcher: async () => {
      gets++;
      return { ok: true, status: 200 };
    },
  });
  assert.equal(result.installable, false);
  assert.equal(gets, 0);
});

test('a registry denial stops the native variant wait before any backoff', async () => {
  let views = 0;
  const run = () =>
    waitUntilInstallable([ARM64], {
      runner: async () => {
        views++;
        return { code: 1, stderr: 'npm error code E403' };
      },
      sleeper: async () => {},
      logger: quiet,
    });
  await assert.rejects(run, /denied/u);
  assert.equal(views, 1);
});
