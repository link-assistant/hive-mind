/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeSentryLog } from '../src/lib/telemetry/instrument.sanitize.mjs';
import { execVersionCommand } from '../src/lib/version/command.mjs';
import { getVersion } from '../src/lib/version/index.mjs';
import { parseVersion } from '../src/lib/version/parsers.mjs';
import { getVersionInfo } from '../src/lib/version/info.mjs';

test('structured logs mask arbitrary nested secrets including the value in typed attributes', () => {
  const event = { attributes: { access_token: { type: 'string', value: 'secret-canary' }, headers: { Authorization: 'secret-canary' }, count: 7 } };
  event.self = event;
  const result = sanitizeSentryLog(event);
  assert.equal(result.self, event);
  assert.equal(result.attributes.count, 7);
  assert.doesNotMatch(JSON.stringify(result.attributes), /secret-canary/);
});
test('optional telemetry does not alter a successful value or replace a thrown error', async () => {
  const { withSentry, initializeSentry, flushSentry, closeSentry } = await import('../src/lib/telemetry/sentry.mjs');
  await initializeSentry({ noSentry: true });
  const error = new Error('original');
  assert.equal(await withSentry(() => 42, 'disabled')(), 42);
  await assert.rejects(
    withSentry(() => {
      throw error;
    }, 'disabled')(),
    e => e === error
  );
  await flushSentry();
  await closeSentry();
});
test('version command failure is visible without echoing arguments or partial stdout', async () => {
  const lines = [];
  const result = await execVersionCommand('echo secret-canary && exit 5', 2000, { onDiagnostic: line => lines.push(line) });
  assert.equal(result, null);
  assert.doesNotMatch(lines.join(' '), /secret-canary/);
  assert.match(lines.at(-1), /failed=true/);
});
test('version gathering reports sanitized errors and preserves unfamiliar version spellings', async () => {
  assert.equal(typeof (await getVersion()), 'string');
  assert.equal(parseVersion('node', 'custom-build'), 'custom-build');
  const result = await getVersionInfo(false, null, {
    runCommand: async () => {
      throw Error('Authorization: Bearer ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    },
  });
  assert.equal(result.success, false);
  assert.doesNotMatch(result.error, /ABCDEFGHIJKLMN/);
});
