/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { ciProbes } from '../scripts/lib/ci-probes.mjs';
import { scan, check, hasTest } from '../scripts/failure-inventory.mjs';
test('changed silent failures need a decision, exact digest and test even when the original catch line is unchanged', () => {
  const key = 'src/cleanup.mjs';
  const entry = body => ({ [key]: scan(key, 'try { await work(); } catch (err) {\n' + body + '\n}') });
  const original = entry('throw err;');
  const changed = entry('returnValue = null;');
  assert.deepEqual(check(original, original, {}), [key + ' requires review']);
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
 process.exitCode = result;
 process.exit(2);`,
    signal => signals.push(signal)
  );
  for (const kind of ['emptyCatch', 'detached', 'rejection', 'emptyReturn', 'fallback', 'exit', 'exitCode']) assert.ok(summary.includes(kind + '=1'));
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
  for (const source of ["describe.skip('disabled', () => test('probe', () => verify()))", "suite('disabled', {todo:true}, () => it('probe', verify))", "test('empty', () => {})", "test('skipped', t => t.skip())", "it('empty', function () { /* pending */ })", '', '// test("verified")', 'test("placeholder")', "import test from 'node:test'; test.skip('probe', () => {});", "import test from 'node:test'; test('probe', {skip: true}, () => {});"]) {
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

test('every decision references a selected default test or a launcher or stock-package probe in CI', () => {
  const read = file => readFileSync(file, 'utf8');
  const reviews = JSON.parse(read('docs/case-studies/issue-4461/decisions.json'));
  const selected = new Set(execFileSync(process.execPath, ['scripts/run-tests.mjs', '--suite', 'default', '--list'], { encoding: 'utf8' }).trim().split(/\r?\n/));
  const issues = [4193, 2747, 2917, 4267, 3689, 4219, 4031, 4032, 3434, 2843, 4035, 4331, 3723, 3533, 2892, 3530, 2809, 3573, 3433, 2845, 713, 2838, 3048, 3582, 3656, 3572, 4044];
  const rows = read('dev/log/issues/4461/pulls/4462/sub-issues.md')
    .split(/\r?\n/)
    .filter(line => line.startsWith('| #'));
  assert.deepEqual(rows.map(row => Number(row.split('|')[1].trim().slice(1))).sort(), issues.sort());
  for (const row of rows) {
    const references = row
      .split('|')[3]
      .split('·')[1]
      ?.trim()
      .split(', ')
      .filter(item => !item.startsWith('['));
    assert.ok(references?.length, row);
    for (const name of references) assert.ok(selected.has('tests/' + name + '.mjs'), row);
  }
  const script = 'scripts/test-docker-task-pause.sh';
  const fallbacks = 'experiments/issue-4461/start-compat.sh';
  assert.ok(read('.github/workflows/release.yml').includes('run: bash ' + script));
  assert.ok(
    read(script)
      .split('\n')
      .includes('bash ' + fallbacks)
  );
  selected.add(fallbacks);
  for (const name of [script, fallbacks, '.github/workflows/upstream-agents.yml']) {
    for (const match of read(name).matchAll(/^\s*(?:bun|node|python3) (experiments\/\S+)/gm)) selected.add(match[1]);
  }
  const missing = [...new Set(Object.values(reviews).map(review => review.test))].filter(file => !selected.has(file));
  assert.deepEqual(missing, []);
});

test('the first inventory checks paths already removed from the PR against the Git base', async () => {
  const { reviewBaseRemovals } = await import('../scripts/failure-inventory.mjs');
  const file = 'src/old.mjs';
  const noSignals = 'src/quiet.mjs';
  const retained = 'src/still-present.mjs';
  const original = {};
  const source = 'try { await cleanup(); } catch {}';
  const calls = [];
  const base = 'a'.repeat(40);
  const snapshot = reviewBaseRemovals(base, { [retained]: 'present' }, original, {}, (...args) => {
    calls.push(args);
    if (args[0] === 'diff') return [file, noSignals, retained, 'docs/example.md', ''].join('\0');
    if (args[1] === base + ':' + file) return source;
    if (args[1] === base + ':' + noSignals) return 'export const ok = true;';
    throw new Error('unexpected base read');
  });
  assert.equal(calls.length, 3);
  assert.ok(calls[0].includes('--no-renames'));
  assert.deepEqual(original, {});
  assert.equal(snapshot[file], scan(file, source));
  assert.match(snapshot[noSignals], /entry=1/);
  assert.deepEqual(check({}, snapshot, {}), [file + ' requires review of removal', noSignals + ' requires review of removal']);
  const originalFile = { [file]: snapshot[file] };
  const removed = { removed: true, digest: snapshot[file].split(' ')[0], reason: 'Retired old command', test: 'tests/removal.mjs' };
  assert.deepEqual(
    check({}, originalFile, { [file]: removed }, () => true),
    []
  );
  assert.deepEqual(
    check({}, originalFile, { [file]: { ...removed, digest: 'other' } }, () => true),
    [file + ' requires review']
  );
});

test('the lifecycle gate rejects omitted, skipped, pending and duplicate cases despite unrelated passes', async () => {
  const { requiredCases, verifyLifecycle } = await import('../scripts/check-lifecycle-cases.mjs');
  const lines = requiredCases.map((name, i) => 'ok ' + (i + 1) + ' - ' + name);
  verifyLifecycle(lines.join('\n'));
  const [first, ...others] = lines;
  for (const result of ['ok 1 - unrelated', first + ' # SKIP', first + ' # TODO', 'not ' + first, '    ' + first, first + '\n' + first]) {
    assert.throws(() => verifyLifecycle([result, ...others].join('\n')), /exactly one passing result/);
  }
});

test('an old decision cannot approve a different operation with the same catch', () => {
  const file = 'src/probe.mjs';
  const old = { [file]: scan(file, 'try { read(); } catch { returnValue = null; }') };
  const current = { [file]: scan(file, 'try { publish(); } catch { returnValue = null; }') };
  const reviews = { [file]: { digest: old[file].split(' ')[0], reason: 'Read only probe', test: 'tests/read.mjs' } };
  assert.deepEqual(
    check(current, old, reviews, () => true),
    [file + ' requires review']
  );
});

for (const [name, line, message] of [
  ['no-direct-gh-exec', "exec('gh api user')", 'directGhExec'],
  ['no-unretried-git-network', "spawn('git', ['fetch'])", 'unretriedGitNetwork'],
  ['require-network-retry', 'fetch(url)', 'http'],
  ['no-slow-await-in-telegram-handler', 'bot.command("solve", async () => { await sleep(5); })', 'slowAwait'],
]) {
  test(name + ' requires a real line comment with a reason local to the operation', async () => {
    const { Linter } = await import('eslint');
    const { default: rule } = await import('../eslint-rules/' + name + '.mjs');
    const linter = new Linter();
    const checkSource = code => linter.verify(code, { plugins: { local: { rules: { [name]: rule } } }, rules: { ['local/' + name]: 'error' } }).map(diagnostic => diagnostic.messageId);
    const marker = name === 'no-slow-await-in-telegram-handler' ? 'hive-handler-slow-ok' : name === 'require-network-retry' ? 'network-retry-ok' : 'github-retry-ok';
    const reason = '// ' + marker + ': deliberate probe';
    assert.deepEqual(checkSource(reason + '\n' + line), []);
    assert.deepEqual(checkSource('const example = "' + reason + '"; ' + line), [message]);
    assert.deepEqual(checkSource('// ' + marker + ':   \n' + line), [message]);
    assert.deepEqual(checkSource('other(); ' + reason + '\n' + line), [message]);
    if (name === 'no-slow-await-in-telegram-handler') {
      assert.deepEqual(checkSource('const handle = async () => { await sleep?.(1); }; const alias = handle; bot["command"]("solve", alias);'), [message]);
    }
  });
}

test('command diagnostics cannot discard a stream behind a computed conversion or an overridden success flag', async () => {
  const { Linter } = await import('eslint');
  const { default: rule } = await import('../eslint-rules/no-discarded-command-stream.mjs');
  const linter = new Linter();
  const checkSource = code => linter.verify(code, { plugins: { local: { rules: { streams: rule } } }, rules: { 'local/streams': 'error' } }).map(diagnostic => diagnostic.messageId);
  assert.deepEqual(checkSource('const result = {...other, success:true, output:r.stdout || r.stderr}'), []);
  assert.deepEqual(checkSource('const result = {success:true, ...other, output:r.stdout || r.stderr}'), ['discarded']);
  assert.deepEqual(checkSource('r.stderr["trim"]() || r.stdout'), ['discarded']);
});

test('acceptance ledgers link to existing evidence relative to their own directory', () => {
  const directory = new URL('../dev/log/issues/4461/pulls/4462/', import.meta.url);
  for (const name of ['carry-forward', 'sub-issues', 'verification', 'task-control']) {
    const ledger = new URL(name + '.md', directory);
    for (const [, target] of readFileSync(ledger, 'utf8').matchAll(/\]\(([^)]+)\)/gu)) {
      const url = new URL(target, ledger);
      if (url.protocol === 'file:') assert.ok(existsSync(url), name + ' references missing ' + target);
    }
  }
});

test('a wrapper without error markers still needs review when its operation changes', () => {
  const file = 'scripts/dispatch.mjs';
  const snapshot = text => ({ [file]: scan(file, text) });
  const original = snapshot("import './read.mjs';");
  const actual = snapshot("import './publish.mjs';");
  assert.match(original[file], /entry=1/);
  const decision = { digest: original[file].split(' ')[0], reason: 'Read operation only', test: 'tests/dispatch.mjs' };
  assert.deepEqual(
    check(actual, original, { [file]: decision }, () => true),
    [file + ' requires review']
  );
  assert.deepEqual(
    check(actual, {}, {}, () => true),
    [file + ' requires review']
  );
});

test('entry helpers preserve literal argv, the default agent and independent placeholder checks', async () => {
  const { DEFAULT_TOOL } = await import('../src/lib/agents/default-tool.mjs');
  const { buildShellCommand } = await import('../src/lib/runtime/shell-command.mjs');
  const { hasPRTitlePlaceholder, hasPRBodyPlaceholder } = await import('../src/lib/github/pulls/placeholder.mjs');
  assert.equal(DEFAULT_TOOL, 'codex');
  const args = ['a b', "team's", '$HOME', '', 'line\nbreak'];
  const command = buildShellCommand('printf', ['%s\\0', ...args]);
  assert.deepEqual(execFileSync('sh', ['-c', command], { encoding: 'utf8' }).split('\0'), [...args, '']);
  assert.equal(hasPRTitlePlaceholder('[WIP] Recovery'), true);
  assert.equal(hasPRTitlePlaceholder('Recovery'), false);
  assert.equal(hasPRBodyPlaceholder('### 🚧 Status'), true);
  assert.equal(hasPRBodyPlaceholder('Receipt checked'), false);
});

test('workflow and release probe references stay in change detection and failure review', () => {
  const reviews = JSON.parse(readFileSync('docs/case-studies/issue-4461/decisions.json', 'utf8'));
  for (const path of ciProbes) {
    assert.ok(existsSync(path), path);
    assert.ok(reviews[path] && !reviews[path].removed, path);
  }
  // Match tracked scripts, excluding generated paths inside disposable containers.
  const files = execFileSync('git', ['ls-files', '-z', '--', '.github/workflows', '.github/actions', 'scripts', 'experiments'], { encoding: 'utf8', maxBuffer: 8388608 }).split('\0');
  const tracked = new Set(files);
  for (const file of files) {
    if (file.startsWith('experiments/') || !/\.(?:[cm]?js|py|sh|ya?ml)$/.test(file)) continue;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (/^\s*(?:#|\/\/|\*)/.test(line)) continue;
      for (const [path] of line.matchAll(/\bexperiments\/[\w./-]+\.(?:[cm]?js|py|sh|json)\b/g)) {
        if (tracked.has(path)) assert.ok(ciProbes.has(path), file + ' refers to ' + path);
      }
    }
  }
});

test('operation detail indexes callbacks, returned values and ignored outcomes without source text', () => {
  const detail = [];
  scan('src/file.mjs', 'async function f(){ await send("private"); read(err => handle(err)); return {ok:false}; }', row => detail.push(row));
  for (const type of ['callback', 'returnedValue', 'discardedResult']) assert.ok(detail.some(row => row.type === type && row.line === 1));
  assert.doesNotMatch(JSON.stringify(detail), /private|send|handle/);
});
