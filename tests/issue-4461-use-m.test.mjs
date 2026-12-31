// @hive-mind-test-suite default,pr-essential
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, writeFile, readFile, readlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { resolvers } from 'use-m';
import { loadUseM } from 'use-m/load';
import { fetchUseMCodeFromCdn } from '../src/lib/runtime/modules/use-m-bootstrap.mjs';

const source = '({use(){}})'.padEnd(512, '/');
test('the Hive bootstrap keeps the deadline until body completion and retries a stalled read', async () => {
  const requests = [];
  const code = await fetchUseMCodeFromCdn({
    timeoutMs: 30,
    sleepImpl: async () => {},
    fetcher: async (url, { signal }) => {
      requests.push(signal);
      if (requests.length > 1) return new globalThis.Response(source);
      return {
        ok: true,
        text: async () => {
          await delay(250, null, { signal });
          return 'late';
        },
      };
    },
  });
  assert.equal(code, source);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].aborted, true);
  assert.equal(requests[1].aborted, false);
});

test('the installed use-m loader aborts a stalled response body and recovers from its mirror', async () => {
  const calls = [];
  const evaluated = [];
  const result = await loadUseM({
    sources: ['primary', 'mirror'],
    maxAttemptsPerSource: 1,
    timeoutMs: 25,
    retryDelayMs: 0,
    evaluate: code => {
      evaluated.push(code);
      return { use: () => 'loaded' };
    },
    fetch: async (url, { signal }) => {
      calls.push({ url, signal });
      if (url === 'mirror') return new globalThis.Response(source);
      return {
        ok: true,
        text: async () => {
          await delay(150, null, { signal });
          return source;
        },
      };
    },
  });
  assert.equal(result.use(), 'loaded');
  assert.deepEqual(
    calls.map(call => call.url),
    ['primary', 'mirror']
  );
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal.aborted, false);
  assert.deepEqual(evaluated, [source]);
});

test('the installed npm resolver can recover a dangling owned alias without unlinking another package', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'use-m isolated '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const root = join(dir, 'lib', 'node_modules');
  await mkdir(bin);
  await mkdir(root, { recursive: true });
  await symlink('../lib/node_modules/sample-v-latest/cli.js', join(bin, 'sample'));
  await symlink('../lib/node_modules/unrelated-v-latest/cli.js', join(bin, 'other'));
  await writeFile(
    join(bin, 'npm'),
    `#!/bin/sh
set -eu
root="$HOME/lib/node_modules"
case "$1" in
 root) echo "$root";;
 install)
 echo "$*" >> "$HOME/calls"
 if [ -L "$HOME/bin/sample" ]; then
  echo "npm error code EEXIST" >&2
  echo "npm error path $HOME/bin/sample" >&2
  exit 1
 fi
 package="$root/sample-v-1.2.3"
 /bin/mkdir -p "$package"
 echo '{"name":"sample","version":"1.2.3","main":"index.js"}' > "$package/package.json"
 echo 'module.exports=1' > "$package/index.js";;
 *) exit 2;;
esac
`,
    { mode: 0o700 }
  );
  await resolvers.npm('sample@1.2.3', async path => path, { env: { HOME: dir, PATH: bin, npm_config_prefix: dir }, installMaxAttempts: 1 });
  const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n');
  assert.deepEqual(calls, ['install -g sample-v-1.2.3@npm:sample@1.2.3', 'install -g sample-v-1.2.3@npm:sample@1.2.3']);
  assert.equal(await readlink(join(bin, 'other')), '../lib/node_modules/unrelated-v-latest/cli.js');
});
