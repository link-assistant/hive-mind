/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatFatalError } from '../src/lib/runtime/errors/error-formatting.mjs';
import { firstErrorText } from '../src/lib/runtime/errors/error-text.mjs';
import { repositoryFailure } from '../src/lib/runtime/errors/repository-setup-failure.mjs';
import { compactionReport } from '../src/lib/logging/compaction-report.mjs';

function setEnv(t, key, value) {
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  process.env[key] = value;
}

test('disabled verbosity keeps stack frames out of fatal diagnostics', t => {
  setEnv(t, 'HIVE_MIND_VERBOSE', 'false');
  setEnv(t, 'VERBOSE', '1');
  const failure = new Error('launch refused');
  failure.stack = 'private stack';
  assert.equal(formatFatalError(failure), '❌ Error: launch refused');
  assert.match(formatFatalError(failure, { verbose: true }), /private stack/);
});

test('fatal and setup errors protect secrets in summaries, causes, stacks and operation names', t => {
  const token = 'synthetic-' + '4461-diagnostic-canary';
  setEnv(t, 'GITHUB_TOKEN', token);
  const failure = new Error('launch ' + token, { cause: new Error('denied ' + token) });
  const fatal = formatFatalError(failure, { verbose: true });
  const setup = repositoryFailure('fetch ' + token, 'fatal: early EOF ' + token, true);
  assert.match(fatal, /Caused by: Error: denied/);
  assert.match(setup, /early EOF/);
  assert.equal(fatal.includes(token), false);
  assert.equal(setup.includes(token), false);
});

test('non-JSON throws retain useful evidence without a secondary fatal error', () => {
  const failure = { offset: 42n };
  failure.self = failure;
  assert.match(formatFatalError(failure), /42/);
  const unreadable = {
    get message() {
      throw new Error('getter failed');
    },
  };
  assert.match(formatFatalError(new Error('failed', { cause: unreadable })), /Error: failed/);
  assert.equal(firstErrorText([unreadable, 'useful detail']), 'useful detail');
});

test('invalid usage cannot become a measured compaction threshold', () => {
  for (const invalid of [true, [150000], 1.1, '0x20', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(compactionReport({ _compaction: { limit: 150000 } }, { autoCompactTokenLimit: invalid }), 'Auto-compaction at 150k tokens (configured)');
  }
  assert.equal(compactionReport({ _compaction: { window: 200000, pct: 110 } }), 'Auto-compaction threshold unknown');
});
