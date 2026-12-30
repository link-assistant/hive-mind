/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('do sends one literal prompt and requires the final main Claude result and a clean exit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'do agent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'claude fixture');
  const received = join(dir, 'args');
  await writeFile(
    binary,
    `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.ARGS,JSON.stringify(process.argv.slice(2)));
console.log(process.env.EVENTS);
process.exitCode = Number(process.env.CODE);`,
    { mode: 0o700 }
  );
  const prompt = 'quote " spaces $HOME prompt-canary';
  const success = { type: 'result', subtype: 'success', is_error: false };
  for (const [events, code, expected] of [
    [[success], 0, 0],
    [[success], 7, 7],
    [[], 0, 1],
    [[{ ...success, is_error: true }], 0, 1],
    [[success, { type: 'assistant' }], 0, 1],
    [[{ ...success, parent_tool_use_id: 'nested' }], 0, 1],
    [[success, { type: 'system', subtype: 'task_notification', status: 'stopped', task_id: 'lost' }], 0, 1],
    [['corrupt'], 0, 1],
  ]) {
    const result = spawnSync(process.execPath, ['do.mjs', prompt], { encoding: 'utf8', env: { HOME: dir, PATH: process.env.PATH, CLAUDE_PATH: binary, EVENTS: events.map(e => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n'), CODE: String(code), ARGS: received } });
    assert.equal(result.status, expected, result.stderr.slice(0, 200));
    const args = JSON.parse(await readFile(received, 'utf8'));
    assert.deepEqual(
      args.filter(value => value.includes('canary')),
      [prompt]
    );
    assert.doesNotMatch(result.stderr, /prompt-canary/);
    if (!expected) assert.deepEqual(JSON.parse(result.stdout), success);
  }
});

test('failed launches and truncated JSON streams do not authorize another invocation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'partial-stream-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'claude');
  const calls = join(dir, 'started');
  const run = () => spawnSync(process.execPath, ['do.mjs', 'prompt-canary'], { encoding: 'utf8', env: { HOME: dir, PATH: process.env.PATH, CLAUDE_PATH: binary, CALLS: calls } });
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
  assert.doesNotMatch(missing.stderr, /prompt-canary/);
  await writeFile(
    binary,
    `#!/usr/bin/env node
require('node:fs').appendFileSync(process.env.CALLS,'1');
process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'hello 世界'}));
process.stdout.write('{"type":');`,
    { mode: 0o700 }
  );
  const partial = run();
  assert.equal(partial.status, 1);
  assert.match(partial.stdout, /hello 世界/);
  assert.equal(await readFile(calls, 'utf8'), '1');
});
