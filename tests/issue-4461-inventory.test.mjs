/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scan, check, hasTest } from '../scripts/failure-inventory.mjs';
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

test('deleting the last failure path requires evidence, even when the file survives', () => {
  const file = 'src/watcher.mjs';
  const original = { [file]: scan(file, 'watch().catch(warn)') };
  assert.match(check({}, original, {})[0], /removal/);
  const removal = { removed: true, digest: original[file].split(' ')[0], reason: 'The caller now handles this rejection', test: 'tests/moved.mjs' };
  assert.deepEqual(
    check({}, original, { [file]: removal }, () => true),
    []
  );
  assert.match(check({}, original, { [file]: removal }, () => false)[0], /test/);
  assert.match(check(original, original, { [file]: removal })[0], /removal/);
});

test('a reference to an empty or skipped test cannot justify a new silent fallback', () => {
  const file = 'src/probe.mjs';
  const actual = { [file]: scan(file, 'work().catch(() => null)') };
  const decision = { digest: actual[file].split(' ')[0], reason: 'Optional lookup', test: 'tests/empty.test.mjs' };
  for (const source of ['', '// test("verified")', 'test("placeholder")', "import test from 'node:test'; test.skip('probe', () => {});", "import test from 'node:test'; test('probe', {skip: true}, () => {});"]) {
    assert.match(check(actual, {}, { [file]: decision }, path => hasTest(path, source))[0], /test/);
  }
});

test('the base review cannot disappear by restoring a fallback or deleting a post-baseline module', () => {
  const file = 'src/load.mjs';
  const original = { [file]: scan(file, 'read().catch(report)') };
  const prior = { [file]: { digest: original[file].split(' ')[0], reason: 'Report missing store', test: 'tests/load.mjs' } };
  const exists = () => true;
  assert.match(check(original, original, {}, exists, prior)[0], /requires review/);
  assert.match(check({}, {}, {}, exists, prior)[0], /removal/);
  const tombstone = { [file]: { ...prior[file], removed: true } };
  assert.deepEqual(check({}, {}, tombstone, exists, prior), []);
  assert.deepEqual(check({}, {}, tombstone, exists, tombstone), []);
  assert.match(check({}, {}, { [file]: { ...tombstone[file], digest: 'unknown' } }, exists, prior)[0], /requires review/);
});
