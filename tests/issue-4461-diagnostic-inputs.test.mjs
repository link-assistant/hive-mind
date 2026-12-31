/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnoseFailure } from '../src/lib/runtime/errors/diagnosis.mjs';
import { enhanceArgumentError } from '../src/lib/runtime/errors/input-diagnostics.mjs';
import { parseIntegerEnv, parseNumberEnv } from '../src/lib/config/env-config.mjs';

test('unreadable SDK fields do not obscure independent cause evidence', () => {
  const fail = () => {
    throw new Error('inaccessible');
  };
  const inner = Object.defineProperties({ code: 'ENOSPC', stderr: 'disk exhausted' }, { cause: { get: fail }, message: { get: fail } });
  const error = Object.defineProperties({ cause: inner, requestId: 'delivery-1' }, { response: { get: fail }, code: { get: fail } });
  const report = diagnoseFailure('save', error);
  assert.match(report.publicMessage, /No space left/);
  assert.match(report.message, /delivery-1.*ENOSPC disk exhausted/);
});

test('diagnostic attempt and timestamp cannot introduce arbitrary public text', () => {
  const report = diagnoseFailure('save', { message: 'primary' }, { attempt: 'private-canary', at: 'private-canary' });
  assert.doesNotMatch(JSON.stringify(report), /private-canary/);
  assert.match(report.message, /primary/);
});

test('unknown inline assignments are located without exposing values', () => {
  const error = enhanceArgumentError(new Error('Unknown argument: access'), ['--access=private-canary']);
  assert.deepEqual(error.inputLocations, [{ index: 0, input: '--access' }]);
  assert.doesNotMatch(error.message, /private-canary/);
});

test('invalid numeric settings warn once without printing unrelated secrets', t => {
  const warnings = [];
  t.mock.method(console, 'warn', line => warnings.push(line));
  for (const [name, parse] of [
    ['HIVE_MIND_TEST_INT', parseIntegerEnv],
    ['HIVE_MIND_TEST_FLOAT', parseNumberEnv],
  ]) {
    const original = process.env[name];
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
    process.env[name] = 'private-canary';
    assert.equal(parse(name, 5), 5);
    assert.equal(parse(name, 5), 5);
  }
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(warnings.join(' '), /private-canary/);
});
