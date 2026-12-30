/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { effectiveThinking } from '../src/lib/agents/effective-thinking.mjs';
import { executeCodexCommand, validateCodexConnection } from '../src/lib/agents/tools/codex.mjs';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-native-effort-2526-'));
const previousHotLoad = process.env.HIVE_MIND_MODELS_HOT_LOAD;
const previousStateDir = process.env.HIVE_MIND_STATE_DIR;
const previousPath = process.env.PATH;
const previousCodexPath = process.env.CODEX_PATH;
process.env.HIVE_MIND_MODELS_HOT_LOAD = '0';
process.env.HIVE_MIND_STATE_DIR = path.join(workspace, 'state');
const events = [{ type: 'thread.started', thread_id: 'effort-regression' }, { type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }].map(event => JSON.stringify(event)).join('\n');

try {
  const binDir = path.join(workspace, 'bin');
  const capturedArgs = path.join(workspace, 'connection-args.json');
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'codex'), `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nif (args[0] === 'debug') console.log(JSON.stringify({ models: [{ slug: 'future-connection', supported_reasoning_levels: [{ effort: 'ultra' }] }] }));\nelse if (args[0] === '--version') console.log('codex-cli 0.160.0');\nelse { fs.writeFileSync(${JSON.stringify(capturedArgs)}, JSON.stringify(args)); console.log('ok'); }\n`, { mode: 0o755 });
  const run = { tool: 'codex', model: 'gpt-6.3-astra', _thinking: {} };
  for (const [model, resume, expected, think] of [
    ['gpt-6.3-astra', null, 'low', 'default'],
    ['gpt-6.3-astra', null, 'low', 'off'],
    ['gpt-6.3-astra', null, 'low'],
    ['gpt-6.3-astra', 'existing-session', 'low'],
    ['gpt-6.1-sol', null, 'low'],
    ['gpt-6.1-sol', 'existing-session', 'low'],
    ['gpt-6-sol', null, 'none'],
    ['unknown-coder', null, null],
  ]) {
    const commands = [];
    const fakeDollar =
      () =>
      (strings, ...values) => {
        commands.push(strings.reduce((result, part, index) => result + part + (values[index] ?? ''), ''));
        return {
          async *stream() {
            yield { type: 'stdout', data: Buffer.from(events) };
            yield { type: 'exit', code: 0 };
          },
        };
      };
    const result = await executeCodexCommand({
      tempDir: workspace,
      branchName: 'reasoning-test',
      prompt: 'test',
      systemPrompt: '',
      argv: { ...run, model, resume, think, verbose: false, baseBranch: '' },
      log: async () => {},
      formatAligned: (icon, label, value = '') => `${icon} ${label} ${value}`,
      getResourceSnapshot: async () => ({ memory: 'Mem:\n  available', load: '0.00' }),
      feedbackLines: [],
      codexPath: path.join(binDir, 'codex'),
      $: fakeDollar,
      calculatePricing: async () => null,
    });
    assert.equal(result.success, true);
    assert.equal(commands.length, 1);
    assert.equal(effectiveThinking(run, 'off (disabled)'), expected === 'none' ? 'off' : expected);
    if (expected) assert.ok(commands[0].includes(`model_reasoning_effort=${expected}`));
    else assert.ok(!commands[0].includes('model_reasoning_effort='));
    if (resume) assert.ok(commands[0].includes(`exec -C "${workspace}" resume "${resume}"`));
  }
  process.env.HIVE_MIND_MODELS_HOT_LOAD = '1';
  const selected = path.join(binDir, 'selected codex');
  fs.renameSync(path.join(binDir, 'codex'), selected);
  fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
  process.env.CODEX_PATH = selected;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  const codexProvider = { model: null, models: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.3-astra' }] };
  assert.equal(await validateCodexConnection('default', false, { codexProvider }), true);
  assert.ok(JSON.parse(fs.readFileSync(capturedArgs, 'utf8')).includes('gpt-6.3-astra'));
  assert.equal(await validateCodexConnection('future-connection'), true);
  const connectionArgs = JSON.parse(fs.readFileSync(capturedArgs, 'utf8'));
  assert.ok(connectionArgs.includes('model_reasoning_effort=ultra'));
  assert.ok(connectionArgs.includes('rollout_token_budget=500000'), 'connection checks must retain the cap when the closest supported effort delegates');
} finally {
  if (previousCodexPath === undefined) delete process.env.CODEX_PATH;
  else process.env.CODEX_PATH = previousCodexPath;
  if (previousPath === undefined) delete process.env.PATH;
  else process.env.PATH = previousPath;
  if (previousHotLoad === undefined) delete process.env.HIVE_MIND_MODELS_HOT_LOAD;
  else process.env.HIVE_MIND_MODELS_HOT_LOAD = previousHotLoad;
  if (previousStateDir === undefined) delete process.env.HIVE_MIND_STATE_DIR;
  else process.env.HIVE_MIND_STATE_DIR = previousStateDir;
  fs.rmSync(workspace, { recursive: true, force: true });
}
console.log('Issue #2526 native Codex new/resume/connection command tests passed.');
