/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { $, sh } from 'command-stream';
import { completeGitOutput } from '../src/lib/git/verified-output.mjs';
import { ProcessRunner } from 'command-stream/process-runner';
import { isFixtureProcessAlive } from '../experiments/issue-3785/process-liveness.mjs';

globalThis.use = async name => import(name.replace(/@\d[^/]*$/u, ''));
const { executeOpenCodeCommand } = await import('../src/lib/agents/tools/opencode.mjs');

test('OpenCode stops its own workers without replacing repository files', { skip: process.platform !== 'linux', timeout: 10000 }, async t => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cli with spaces '));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const command = path.join(tempDir, 'fixture cli');
  const config = path.join(tempDir, 'opencode.json');
  await writeFile(config, '{"existing":true}');
  await writeFile(
    command,
    `#!${process.execPath}
if(process.argv[2] === '--version') { console.log('2.5.1'); process.exit(0); }
const fs = require('node:fs');
const child = require('node:child_process').spawn('/bin/sleep', ['3'], {stdio:'ignore',env:{}});
child.unref();
fs.writeFileSync('observed', JSON.stringify({pid:child.pid, prompt:fs.readFileSync(0,'utf8'), config:process.env.OPENCODE_CONFIG_CONTENT, args:process.argv.slice(2)}));
console.log(JSON.stringify({type:'step_finish',part:{reason:'stop'}}));
`,
    { mode: 0o700 }
  );
  const result = await executeOpenCodeCommand({
    tempDir,
    branchName: 'fixture',
    prompt: 'literal $VALUE "two words"\n',
    systemPrompt: 'Test.',
    argv: { model: 'grok', resume: 'two words' },
    log: async () => {},
    formatAligned: (_icon, label) => label,
    getResourceSnapshot: async () => ({ memory: 'Mem:\n  1 GB available', load: '0' }),
    opencodePath: command,
    $,
  });
  const observed = JSON.parse(await readFile(path.join(tempDir, 'observed')));
  for (let attempt = 0; attempt < 40 && isFixtureProcessAlive(observed.pid); attempt++) await delay(10);
  assert.equal(isFixtureProcessAlive(observed.pid), false);
  assert.equal(result.success, true);
  assert.equal(await readFile(config, 'utf8'), '{"existing":true}');
  assert.equal(JSON.parse(observed.config).permission.external_directory, 'allow');
  assert.ok(observed.prompt.endsWith('literal $VALUE "two words"\n'));
  assert.ok(observed.args.includes('two words'));
});

test('direct argv, cancellation and repeated waits release a shared abort signal', { timeout: 10000 }, async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const args = ['two words', '"quotes"', '$HOME', 'a;b', ''];
  for (const cancel of [false, false, true]) {
    const script = 'console.log(JSON.stringify(process.argv.slice(1)))' + (cancel ? ';setTimeout(()=>{},3000)' : '');
    const runner = new ProcessRunner({ mode: 'exec', file: process.execPath, args: ['-e', script, ...args] }, { signal, mirror: false, stdin: 'ignore', capture: false });
    let data = '';
    runner.on('stdout', chunk => {
      data += chunk;
      if (cancel) controller.abort();
    });
    const result = await runner;
    await runner.waitForExit();
    assert.deepEqual(JSON.parse(data), args);
    assert.equal(result.code, cancel ? 143 : 0);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  }
});

test('a timed out command retains diagnostics without certifying partial Git output', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  const result = await sh('printf partial; printf diagnostic >&2; exec sleep 3', { timeout: 500, mirror: false });
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, 'SIGTERM');
  assert.equal(result.code, 143);
  assert.equal(String(result.stdout), 'partial');
  assert.match(String(result.stderr), /diagnostic/);
  assert.equal(completeGitOutput(result), false);
});
