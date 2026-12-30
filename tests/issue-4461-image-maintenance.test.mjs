/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const container = 'a'.repeat(64);
const host = 'sha256:' + 'b'.repeat(64);
const stale = 'sha256:' + 'c'.repeat(64);
async function run(t, scenario, args = [], script = 'preload-dind-isolation-image') {
  const dir = await mkdtemp(join(tmpdir(), 'image-preload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = join(dir, 'calls');
  await writeFile(calls, '');
  const stub = async (name, body) => writeFile(join(dir, name), '#!/bin/bash\necho "' + name + ' $*" >>"$CALLS"\n' + body, { mode: 0o700 });
  await stub('df', 'echo usage');
  await stub('sudo', '[[ "$CASE" != denied ]]');
  await stub(
    'docker',
    `
missing() { echo "Error: No such image: hive:test" >&2; exit 1; }
case "$*" in
  "container inspect "*) echo ${container};;
  "image inspect "*)
    [[ "$CASE" = denied ]] && { echo "permission denied" >&2; exit 1; }
    [[ "$CASE" = missing && ! -e "$CALLS.pull" ]] && missing
    echo ${host};;
  pull*) : >"$CALLS.pull";;
  "exec "*" image inspect "*)
    [[ "$CASE" = unavailable ]] && { echo "socket failed" >&2; exit 1; }
    [[ "$CASE" = malformed ]] && exit 0
    [[ "$CASE" = unchanged ]] && { echo ${stale}; exit 0; }
    [[ "$CASE" = stale && ! -e "$CALLS.loaded" ]] && { echo ${stale}; exit 0; }
    [[ "$CASE" != match && ! -e "$CALLS.loaded" ]] && missing
    echo ${host};;
  save*) [[ "$CASE" != partial ]];;
  "exec -i "*" docker load") : >"$CALLS.loaded";;
  *) exit 4;;
esac`
  );
  const result = spawnSync(process.execPath, ['scripts/' + script + '.mjs', ...args, '--image', 'hive:test'], { encoding: 'utf8', env: { PATH: dir + ':/usr/bin:/bin', CALLS: calls, CASE: scenario, GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' } });
  assert.ifError(result.error);
  return { ...result, calls: await readFile(calls, 'utf8') };
}

for (const scenario of ['denied', 'unavailable', 'malformed', 'partial', 'unchanged', 'stale', 'missing', 'match']) {
  test('nested image preload checks both daemons and both stream exits - ' + scenario, async t => {
    const result = await run(t, scenario);
    assert.equal(result.status === 0, ['match', 'missing', 'stale'].includes(scenario), result.stderr);
    assert.equal(result.calls.includes('docker pull'), scenario === 'missing');
    assert.equal(result.calls.includes('docker save'), ['partial', 'unchanged', 'missing', 'stale'].includes(scenario));
    if (result.calls.includes('docker exec')) assert.match(result.calls, new RegExp('docker exec ' + container + ' docker image inspect'));
  });
}
test('invalid preload arguments cannot select a default target', async t => {
  for (const args of [['--containr', 'bot'], ['--container=-i'], ['--container', 'bad name']]) {
    const result = await run(t, 'match', args);
    assert.notEqual(result.status, 0);
    assert.equal(result.calls, '');
  }
});
test('optional runner cleanup reports partial failure without a success claim', async t => {
  const result = await run(t, 'denied', [], 'free-disk-space');
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /completed successfully/);
  assert.match(result.stderr, /Could not prune/);
  assert.equal(result.calls.match(/^df /gm).length, 2);
});
