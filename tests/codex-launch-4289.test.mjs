/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { validateCodexLaunchModel } from '../src/codex-launch-model.lib.mjs';
import { mapModelToId, resolveCodexReasoningEffort } from '../src/codex.options.lib.mjs';
import { getBundledReasoningCapabilities, normalizeCodexReasoningCapabilities } from '../src/model-reasoning.lib.mjs';
import { getRuntimeModelAlias } from '../src/models/aliases.mjs';
import { isModelCompatibleWithTool, resolveDefaultFallbackModel, validateModelName, validateRuntimeModelName } from '../src/models/index.mjs';
import { validateRuntimeModelInArgs } from '../src/telegram-command-args.lib.mjs';
import { normalizeThinkLevel } from '../src/think-level.lib.mjs';

test('Astra version spellings work with direct and routed Codex validation, mapping and fallback', async () => {
  for (const prefix of ['', 'openai.', 'openai/']) {
    for (const minor of [2, 3]) {
      const input = `${prefix}gpt-6-${minor}-astra`;
      const model = `gpt-6.${minor}-astra`;
      assert.equal(isModelCompatibleWithTool('codex', input), true);
      assert.equal(validateModelName(input, 'codex').mappedModel, prefix + model);
      assert.equal(mapModelToId(input), prefix + model);
      assert.equal((await validateRuntimeModelName(input, 'codex', { availableModels: [model] })).mappedModel, model);
      assert.equal((await validateRuntimeModelName(input, 'codex', { useRouter: true, availableModels: [prefix + model] })).mappedModel, prefix + model);
      assert.equal(resolveDefaultFallbackModel('codex', input), `${prefix}gpt-6.2-sol`);
    }
  }
  assert.equal(validateModelName('openai/formal-ai', 'codex').valid, false);
  const liveModel = 'gpt-6.99-astra';
  assert.equal((await validateRuntimeModelName('gpt-6-99-astra', 'codex', { availableModels: [liveModel] })).mappedModel, liveModel);
  assert.equal(getRuntimeModelAlias('codex', 'gpt-6-99-astra'), liveModel);
});

test('persistent effort survives both bundled and Codex catalogue resolution', () => {
  const bundled = getBundledReasoningCapabilities('openai/gpt-6-3-astra');
  assert.equal(bundled.defaultReasoningEffort, 'medium');
  assert.deepEqual(bundled.supportedReasoningEfforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  const live = normalizeCodexReasoningCapabilities({ supported_reasoning_levels: [{ effort: 'low' }, { effort: 'persistent' }], default_reasoning_level: 'low' });
  assert.deepEqual(live.supportedReasoningEfforts, ['low', 'persistent']);
  assert.equal(normalizeThinkLevel('persistent'), 'persistent');
  assert.equal(resolveCodexReasoningEffort({ model: 'gpt-6-3-astra', think: 'persistent' }).reasoningEffort, 'persistent');
  assert.equal(resolveCodexReasoningEffort({ model: 'gpt-6-3-astra', think: 'persistent' }, { capabilities: live }).reasoningEffort, 'persistent');
});

test('detached attach-logs output includes the warning without a countdown', () => {
  const validation = new URL('../src/solve.validation.lib.mjs', import.meta.url);
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `import { showAttachLogsWarning } from ${JSON.stringify(validation.href)}; await showAttachLogsWarning(true);`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout + result.stderr, /SECURITY WARNING: --attach-logs is ENABLED/u);
  assert.doesNotMatch(result.stdout + result.stderr, /Continuing in 5 seconds|Countdown/u);
});

test('a known missing Codex model is rejected where the task will run', async () => {
  const args = ['--model', 'gpt-6-3-astra'];
  assert.match(await validateRuntimeModelInArgs(args, 'codex', { availableModels: ['gpt-6.2-astra'], deferCodexAvailability: true }), /not in the installed Codex CLI/u);
  assert.match(await validateRuntimeModelInArgs([...args, '--use-router'], 'codex', { availableModels: ['openai.gpt-6.2-astra'], deferCodexAvailability: true }), /not in the selected router/u);
  const base = {
    args,
    image: 'example/task:fixture',
    env: {},
    readConfigured: async () => undefined,
    latest: async () => '0.178.0',
    run: async (binary, argv) => {
      assert.equal(binary, 'docker');
      assert.ok(argv.includes('--network=none'));
      assert.ok(argv.includes('--read-only'));
      return { stdout: 'codex-cli 0.175.0\n{"models":[{"slug":"gpt-6.2-astra"}]}' };
    },
  };
  assert.match(
    await validateCodexLaunchModel({
      ...base,
      probe: async () => {
        throw new Error('stock discovery rejected');
      },
    }),
    /0\.178\.0 could not pass the update or catalogue probe/u
  );
  assert.equal(await validateCodexLaunchModel({ ...base, probe: async () => ['gpt-6.3-astra'] }), null);
  assert.match(await validateCodexLaunchModel({ ...base, args: [...args, '--no-tool-update'] }), /absent from the catalogue/u);
  assert.equal(await validateCodexLaunchModel({ ...base, readConfigured: async () => args[1] }), null);
});
