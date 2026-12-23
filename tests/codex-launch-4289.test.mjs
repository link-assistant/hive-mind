/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { validateCodexLaunchModel } from '../src/lib/agents/codex/launch-model.mjs';
import { mapModelToId, resolveCodexReasoningEffort } from '../src/lib/agents/codex/runtime/options.mjs';
import { getBundledReasoningCapabilities, normalizeCodexReasoningCapabilities } from '../src/lib/models/reasoning.mjs';
import { getRuntimeModelAlias } from '../src/models/aliases.mjs';
import { isModelCompatibleWithTool, resolveDefaultFallbackModel, validateModelName, validateRuntimeModelName } from '../src/models/index.mjs';
import { validateRuntimeModelInArgs } from '../src/lib/telegram/messages/telegram-command-args.mjs';
import { normalizeThinkLevel } from '../src/lib/agents/think-level.mjs';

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
  const validation = new URL('../src/lib/cli/solve/validation.mjs', import.meta.url);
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
  };
  const catalogue = (version, slug) => ({ stdout: `codex-cli ${version}\n${JSON.stringify({ models: [{ slug }] })}` });
  const run = async (binary, argv) => {
    assert.equal(binary, 'docker');
    assert.ok(argv.includes(base.image));
    if (argv.includes('--read-only')) {
      assert.ok(argv.includes('--network=none'));
      return catalogue('0.175.0', 'gpt-6.2-astra');
    }
    assert.match(argv.at(-1), /agentic-cli-freshness\.mjs/u);
    throw new Error('stock discovery rejected by the image updater');
  };
  assert.match(await validateCodexLaunchModel({ ...base, run }), /could not pass the update or catalogue probe in the task image/u);
  assert.equal(await validateCodexLaunchModel({ ...base, run: (binary, argv) => (argv.includes('--read-only') ? run(binary, argv) : catalogue('0.178.0', 'gpt-6.3-astra')) }), null);
  const disabled = await validateCodexLaunchModel({ ...base, run, args: [...args, '--no-tool-update'] });
  assert.match(disabled, /absent from the catalogue/u);
  assert.doesNotMatch(disabled, /could not pass/u);
  assert.equal(await validateCodexLaunchModel({ ...base, run, readConfigured: async () => args[1] }), null);
  assert.equal(
    await validateCodexLaunchModel({
      ...base,
      env: { HIVE_MIND_ALLOW_STOCK_CODEX: '0' },
      run: async (binary, argv) => {
        assert.ok(argv.includes('--read-only'));
        assert.ok(argv.includes('HIVE_MIND_ALLOW_STOCK_CODEX=0'));
        return catalogue('0.178.0', 'gpt-6.3-astra');
      },
    }),
    null
  );
});

for (const launcher of ['solve.mjs', 'cli/solve.mjs']) {
  test(`the task image probe refreshes the catalogue with src/${launcher} installed`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'hive-image-catalogue-'));
    await mkdir(join(dir, 'lib/agents/cli'), { recursive: true });
    t.after(() => rm(dir, { recursive: true, force: true }));
    const env = { PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir, FIXTURE_DIR: dir };
    await mkdir(join(dir, 'cli'));
    await writeFile(join(dir, launcher), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    await symlink(launcher, join(dir, 'solve'));
    await writeFile(
      join(dir, 'codex'),
      `#!/bin/sh
[ -d "$CODEX_HOME" ] || exit 1
if [ "$1" = --version ]; then
  echo 'codex-cli 0.175.0'
elif [ -f "$FIXTURE_DIR/updated" ]; then
  echo '{"models":[{"slug":"gpt-6.3-astra"}]}'
else
  echo '{"models":[{"slug":"gpt-6.2-astra"}]}'
fi
`,
      { mode: 0o700 }
    );
    await writeFile(
      join(dir, 'lib/agents/cli/agentic-cli-freshness.mjs'),
      `import { writeFile } from 'node:fs/promises';
export async function ensureAgenticCliFreshness({ tools, force }) {
  if (!force || tools.join() !== 'codex' || !process.env.HOME.startsWith(process.env.FIXTURE_DIR + '/')) throw new Error('Incorrect probe environment');
  await writeFile(process.env.FIXTURE_DIR + '/updated', '');
  return { status: 'checked', failed: [] };
}`
    );
    const run = async (binary, args, options) => {
      assert.equal(binary, 'docker');
      return promisify(execFile)('/bin/sh', args.slice(args.indexOf('-ec')), { ...options, env });
    };
    assert.equal(await validateCodexLaunchModel({ model: 'gpt-6-3-astra', image: 'example/task:fixture', env, run, readConfigured: async () => undefined }), null);
  });
}
