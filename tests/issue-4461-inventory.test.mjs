/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scan, check } from '../scripts/failure-inventory.mjs';
test('changed silent failures need a decision, exact digest and test even when the original catch line is unchanged', () => {
  const key = 'src/cleanup.mjs';
  const entry = body => ({ [key]: scan(key, 'try { await work(); } catch (err) {\n' + body + '\n}') });
  const original = entry('throw err;');
  const changed = entry('returnValue = null;');
  assert.deepEqual(check(original, original, {}), []);
  assert.match(check(changed, original, {})[0], /requires review/);
  const reviews = { [key]: { digest: changed[key].split(' ')[0], test: 'tests/check.mjs', reason: 'Synthetic control' } };
  assert.match(check(changed, original, reviews, () => false)[0], /missing rationale/);
  assert.deepEqual(
    check(changed, original, reviews, () => true),
    []
  );
  assert.match(check(entry(''), original, reviews)[0], /requires review/);
});
test('distinguish rejections, fallback, empty outcomes, detached work and exit without leaking literals', () => {
  const signals = [];
  const summary = scan(
    'src/test.mjs',
    `async function f(){
 try{await probe()}catch{}
 void background().catch(()=>null);
 return null;
 }
 const fallback = res ?? 'private-value';
 process.exit(2);`,
    signal => signals.push(signal)
  );
  for (const kind of ['emptyCatch', 'detached', 'rejection', 'emptyReturn', 'fallback', 'exit']) assert.ok(summary.includes(kind + '=1'));
  assert.doesNotMatch(JSON.stringify(signals), /private-value/);
});
test('fingerprint transitive packages and require upstream ownership for backports', () => {
  const lock = integrity => scan('package-lock.json', JSON.stringify({ packages: { 'node_modules/nested/node_modules/transitive': { version: '1', integrity, optional: true } } }));
  assert.notEqual(lock('one'), lock('two'));
  const file = 'scripts/install.sh';
  for (const marker of ['patch' + '-package', 'patch_package']) assert.match(scan(file, marker), /workaround=1/);
  const actual = { [file]: scan(file, 'git apply legacy.patch') };
  const decision = { digest: actual[file].split(' ')[0], test: 'tests/probe.mjs', reason: 'Hold legacy packaging' };
  assert.match(check(actual, actual, { [file]: decision }, () => true)[0], /workaround/);
});
