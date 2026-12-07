/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { command as createCommand } from 'command-stream';
import { buildAntigravityInvocation, readAntigravityCapabilities, runAntigravitySession } from '../src/antigravity.lib.mjs';
import { getLiveInputCapability } from '../src/live-input-capabilities.lib.mjs';
import { validateRuntimeModelName } from '../src/models/index.mjs';
import { buildRouterToolServiceUrl } from '../src/router-routes.lib.mjs';

const fixture = fileURLToPath(new URL('../experiments/issue-4243/fake-agy.mjs', import.meta.url));
const help = '--dangerously-skip-permissions\n --effort\n --settings\n --print\n --conversation\n --add-dir\n --output-format text, json, stream-json';
const detect = async text => readAntigravityCapabilities('agy', { run: async () => ({ stderr: text }) });
const run = async ({ capability, argv = { model: 'gemini-fixture' }, prompt = 'fix "this"\n`literal` $HOME; 🧪', scenario = 'success', handler } = {}) => {
  const invocation = buildAntigravityInvocation({ capability: capability ?? (await detect(`${help}\n --input-format`)), argv, prompt });
  const result = await runAntigravitySession({
    command: process.execPath,
    invocation,
    cwd: process.cwd(),
    env: { ...process.env, HIVE_MIND_USE_ROUTER: '0' },
    handler,
    argv,
    createCommand: (binary, args, options) => createCommand(binary, [fixture, '--fixture', scenario, ...args], options),
  });
  return { invocation, result, prompt };
};

test('uses autonomous duplex JSON and preserves prompt bytes and conversation id', { timeout: 5000 }, async () => {
  const { invocation, result, prompt } = await run({ argv: { model: 'gemini-fixture', resume: 'existing-id', think: 'ultra' } });
  assert.deepEqual(invocation.args, ['--dangerously-skip-permissions', '--model', 'gemini-fixture', '--effort', 'max', '--conversation', 'existing-id', '--input-format', 'stream-json', '--output-format', 'stream-json']);
  assert.equal(result.success, true);
  assert.equal(result.resultSummary, prompt);
  assert.equal(result.sessionId, 'existing-id');
  assert.equal(result.resultModelUsage['gemini-fixture'].inputTokens, 2);
});

test('serializes feedback turns and takes cumulative usage from the terminal result', { timeout: 5000 }, async () => {
  let writer;
  let turns = 0;
  const handler = {
    attachToolStdin(stream) {
      writer = stream;
      writer.write(JSON.stringify({ type: 'user', message: { content: 'first feedback' } }));
    },
    detachToolStdin() {
      writer = null;
    },
    markAiBusy() {
      turns++;
    },
    async markAiIdle() {
      if (turns === 1) writer.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'second feedback' }] } }));
    },
  };
  const { result } = await run({ handler });
  assert.equal(result.success, true);
  assert.equal(result.completedTurns, 3);
  assert.equal(result.resultSummary, 'second feedback');
  assert.equal(result.resultModelUsage['gemini-fixture'].inputTokens, 6);
  assert.equal(writer, null);
});

test('selects one-shot stream, JSON, or text before starting the process', { timeout: 5000 }, async () => {
  const choices = [
    [help, 'stream-json'],
    [help.replace(', stream-json', ''), 'json'],
    [help.replace(' --output-format text, json, stream-json', ''), 'text'],
  ];
  for (const [advertised, expected] of choices) {
    const { invocation, result, prompt } = await run({ capability: await detect(advertised) });
    assert.equal(invocation.format, expected);
    assert.equal(invocation.args.at(-1), `--print=${prompt}`);
    assert.equal(result.success, true);
    assert.equal(result.resultSummary, prompt);
  }
  assert.throws(() => buildAntigravityInvocation({ capability: { format: 'text' }, argv: {}, prompt: 'test' }), /autonomous headless/);
});

test('rejects empty and failed turns even with an exit status of zero', { timeout: 5000 }, async () => {
  const empty = await run({ scenario: 'empty' });
  assert.equal(empty.result.success, false);
  assert.match(empty.result.errorInfo.message, /without completing/);
  const failure = await run({ scenario: 'error' });
  assert.equal(failure.result.success, false);
  assert.equal(failure.result.errorInfo.message, 'authentication required');
});

test('exposes native models, same-process input, and Gemini router protocol', async () => {
  assert.deepEqual(await validateRuntimeModelName('custom-model/high', 'antigravity'), { valid: true, mappedModel: 'custom-model/high', has1mSuffix: false, source: 'bundled' });
  assert.equal(getLiveInputCapability('antigravity').mode, 'stream');
  assert.equal(buildRouterToolServiceUrl({ baseUrl: 'http://router.test', dialect: 'native', tool: 'antigravity' }), buildRouterToolServiceUrl({ baseUrl: 'http://router.test', dialect: 'native', tool: 'gemini' }));
});
