/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { command } from 'command-stream';
import { buildAntigravityInvocation, runAntigravitySession } from '../src/lib/agents/tools/antigravity.mjs';
import { fetchAntigravityCatalogue } from '../src/lib/models/catalogue-fetch.mjs';
import { mapModelForTool, validateModelName, validateRuntimeModelName } from '../src/models/index.mjs';
import { validateRuntimeModelInArgs } from '../src/lib/telegram/messages/telegram-command-args.mjs';

const hydrogen = ['low', 'medium', 'high', 'xhigh'].map(tier => `gemini-4-hydrogen-${tier}`);
const availableModels = [...hydrogen, 'gemini-5-oxygen-low', 'gemini-5-oxygen-high', 'gemini-2.5-flash'];
const validate = (model, options) => validateRuntimeModelName(model, 'antigravity', { availableModels, ...options });
const execFileAsync = promisify(execFile);

test('Antigravity checks bundled and unknown IDs against the installed catalogue', async () => {
  const sources = [];
  const getCatalogue = async ({ sourceIds }) => {
    sources.push(sourceIds);
    return { liveOnly: availableModels };
  };
  for (const model of ['hygrogen', 'gemini-4-neon-high']) {
    const result = await validateRuntimeModelName(model, 'antigravity', { getCatalogue, think: 'high' });
    assert.equal(result.valid, false);
    assert.match(result.message, /Unrecognized model:/);
    assert.match(result.message, /Available models for antigravity: .*gemini-4-hydrogen-high/);
    assert.doesNotMatch(result.message, /Available models[^\n]*neon/);
    if (model === 'hygrogen') assert.match(result.message, /Did you mean "hydrogen"\?/);
  }
  assert.deepEqual(sources, [['antigravity-cli'], ['antigravity-cli']]);
  assert.equal(validateModelName('hygrogen', 'antigravity').valid, false);
  assert.equal((await validate('hygrogen', { configuredModel: 'hygrogen' })).valid, false);
});

test('Antigravity resolves available family tiers and reports effort problems for known models', async () => {
  assert.equal((await validate('hydrogen', { think: 'minimal' })).mappedModel, 'gemini-4-hydrogen-low');
  assert.equal((await validate('gemini-4-hydrogen', { think: 'medium' })).mappedModel, 'gemini-4-hydrogen-medium');
  assert.equal((await validate('hydrogen', { think: 'max' })).mappedModel, 'gemini-4-hydrogen-xhigh');
  assert.equal((await validate('google/gemini-4-hydrogen', { think: 'high' })).mappedModel, 'gemini-4-hydrogen-high');
  assert.equal((await validate('oxygen-high')).mappedModel, 'gemini-5-oxygen-high');
  assert.equal((await validate('hydrogen')).mappedModel, 'gemini-4-hydrogen-low');
  assert.equal((await validate('hydrogen', { availableModels: [...hydrogen, 'gemini-6-hydrogen-high'], think: 'high' })).mappedModel, 'gemini-6-hydrogen-high');
  assert.equal(mapModelForTool('antigravity', 'oxygen', { availableModels, think: 'high' }), 'gemini-5-oxygen-high');
  assert.equal(mapModelForTool('antigravity', 'hydrogen', { think: 'medium' }), 'gemini-4-hydrogen-medium');
  assert.equal((await validate('gemini-4-hydrogen-low[1m]')).valid, false);
  assert.match((await validate('oxygen', { think: 'medium' })).message, /supports.*low.*high/i);
  assert.match((await validate('hydrogen-high', { think: 'low' })).message, /conflicts/i);
  assert.match((await validate('gemini-2.5-flash', { think: 'high' })).message, /does not support/i);
});

test('Antigravity uses the router catalogue or falls back when discovery is unavailable', async () => {
  const unavailable = async () => ({ catalogue: { sources: [{ id: 'antigravity-cli', status: 'skipped' }] } });
  assert.equal((await validateRuntimeModelName('hydrogen', 'antigravity', { getCatalogue: unavailable, think: 'high' })).mappedModel, 'gemini-4-hydrogen-high');
  assert.equal((await validateRuntimeModelName('gemini-offline-custom', 'antigravity', { getCatalogue: unavailable })).source, 'provider');
  assert.equal((await validateRuntimeModelName('hygrogen', 'antigravity', { getCatalogue: unavailable })).valid, false);
  const getCatalogue = async ({ sourceIds }) => {
    assert.deepEqual(sourceIds, ['router']);
    return { catalogue: { sources: [{ id: 'router', status: 'ok', models: [{ id: 'gateway/custom' }, { id: 'gemini-4-hydrogen' }] }] } };
  };
  assert.equal((await validateRuntimeModelName('gateway/custom', 'antigravity', { useRouter: true, getCatalogue, think: 'high' })).mappedModel, 'gateway/custom');
  assert.equal((await validateRuntimeModelName(hydrogen[0], 'antigravity', { useRouter: true, getCatalogue })).mappedModel, hydrogen[0]);
  assert.equal((await validateRuntimeModelName('gemini-4-neon-high', 'antigravity', { useRouter: true, getCatalogue })).valid, false);
  for (const special of ['auto', 'formal-ai']) {
    const result = await validateRuntimeModelName(special, 'antigravity', { getCatalogue: () => assert.fail('special selectors should skip discovery') });
    assert.equal(result.mappedModel, special);
  }
});

test('Telegram rejects Antigravity typos and forwards canonical worker, plan and fallback IDs', async () => {
  const args = ['-m', 'hydrogen', '--plan-model=oxygen', '--fallback-model', 'hydrogen-high', '--think', 'high'];
  assert.equal(await validateRuntimeModelInArgs(args, 'antigravity', { availableModels }), null);
  assert.deepEqual(args, ['-m', 'gemini-4-hydrogen-high', '--plan-model=gemini-5-oxygen-high', '--fallback-model', 'gemini-4-hydrogen-high', '--think', 'high']);
  const invalid = await validateRuntimeModelInArgs(['--plan-model', 'hygrogen', '--think=high'], 'antigravity', { availableModels });
  assert.match(invalid, /Did you mean "hydrogen"\?/);
  const max = ['--worker-model=hydrogen', '--think=ultra'];
  assert.equal(await validateRuntimeModelInArgs(max, 'antigravity', { availableModels }), null);
  assert.deepEqual(max, ['--worker-model=gemini-4-hydrogen-xhigh', '--think=xhigh']);
  const budget = ['-m=hydrogen', '--thinking-budget', '40000'];
  assert.equal(await validateRuntimeModelInArgs(budget, 'antigravity', { availableModels }), null);
  assert.deepEqual(budget, ['-m=gemini-4-hydrogen-xhigh', '--thinking-budget', '40000', '--think', 'xhigh']);
  const routed = ['--model=hydrogen', '--think=max', '--use-router'];
  assert.equal(await validateRuntimeModelInArgs(routed, 'antigravity', { availableModels: ['gemini-4-hydrogen'] }), null);
  assert.deepEqual(routed, ['--model=gemini-4-hydrogen', '--think=xhigh', '--use-router']);
});

test('Antigravity suppresses native background updates for catalogue reads and streamed sessions', { timeout: 5000 }, async () => {
  const models = await fetchAntigravityCatalogue({
    env: { ANTIGRAVITY_PATH: 'fixture-agy' },
    run: async (binary, args, { env }) => {
      assert.equal(binary, 'fixture-agy');
      assert.deepEqual(args, ['models']);
      assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      return { stdout: `${hydrogen[2]}\tGemini 4 Hydrogen (High)\n` };
    },
  });
  assert.deepEqual(models.models, [{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }]);
  const invocation = buildAntigravityInvocation({
    capability: { format: 'text', permissionFlag: '--dangerously-skip-permissions', effort: true },
    argv: { model: 'gemini-4-hydrogen-xhigh', think: 'max' },
    prompt: 'OK',
  });
  assert.deepEqual(invocation.args, ['--dangerously-skip-permissions', '--model', 'gemini-4-hydrogen', '--effort', 'xhigh', '--print=OK']);
  const result = await runAntigravitySession({
    command: process.execPath,
    invocation: { ...invocation, args: ['-e', 'console.log(process.env.AGY_CLI_DISABLE_AUTO_UPDATE)'] },
    cwd: tmpdir(),
    env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'false', HIVE_MIND_USE_ROUTER: '0' },
    createCommand: command,
  });
  assert.equal(result.success, true);
  assert.equal(result.resultSummary.trim(), 'true');
});

const setupCatalogueFixture = async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'hive-agy-4274-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agy = join(cwd, 'agy');
  await writeFile(agy, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(availableModels.map(id => `${id}\tFixture model`).join('\n'))});\n`, { mode: 0o700 });
  return { cwd, env: { ...process.env, ANTIGRAVITY_PATH: agy, HIVE_MIND_STATE_DIR: cwd, HIVE_MIND_MODELS_HOT_LOAD: '1' } };
};

test('solve rejects an unknown model and resolves valid arguments before its system checks', { timeout: 15000, skip: process.platform === 'win32' }, async t => {
  const { cwd, env } = await setupCatalogueFixture(t);
  const fixture = fileURLToPath(new URL('../experiments/issue-4274/solve-fixture-preload.mjs', import.meta.url));
  const solve = fileURLToPath(new URL('../src/cli/solve.mjs', import.meta.url));
  const run = args => execFileAsync(process.execPath, ['--import', fixture, solve, 'https://github.com/hive-fixture/example/issues/1', '--tool', 'antigravity', '--dry-run', '--no-auto-language', '--no-sentry', '--log-dir', cwd, ...args], { cwd, env });
  await assert.rejects(run(['--model=hygrogen', '--think=high']), error => {
    assert.equal(error.code, 1);
    assert.match(error.stdout + error.stderr, /Did you mean "hydrogen"\?/);
    assert.doesNotMatch(error.stdout, /SOLVE_MODELS/);
    return true;
  });
  const { stdout } = await run(['--model=hydrogen', '--plan-model=oxygen', '--fallback-model=hydrogen-high', '--think=high']);
  assert.deepEqual(JSON.parse(stdout.match(/SOLVE_MODELS (.*)/)?.[1]), ['gemini-4-hydrogen-high', 'gemini-5-oxygen-high', 'gemini-4-hydrogen-high']);
});

test('hive validates before selecting issues and forwards resolved worker arguments', { timeout: 15000, skip: process.platform === 'win32' }, async t => {
  const { cwd, env } = await setupCatalogueFixture(t);
  const fixture = fileURLToPath(new URL('../experiments/issue-2685/hive-fixture-preload.mjs', import.meta.url));
  await symlink(fileURLToPath(new URL('../experiments/issue-2685/solve.mjs', import.meta.url)), join(cwd, 'solve.mjs'));
  const hive = fileURLToPath(new URL('../src/cli/hive.mjs', import.meta.url));
  const run = args => execFileAsync(process.execPath, ['--import', fixture, hive, 'https://github.com/link-assistant/calculator', '--tool', 'antigravity', '--once', '--all-issues', '--skip-tool-connection-check', '--no-sentry', ...args], { cwd, env: { ...env, HIVE_FIXTURE_SCENARIO: 'success' } });
  await assert.rejects(run(['--model=hygrogen', '--think=high']), error => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /Did you mean "hydrogen"\?/);
    assert.doesNotMatch(error.stdout, /FIXTURE_SOLVER_STARTED/);
    return true;
  });
  const { stdout } = await run(['--model=hydrogen', '--plan-model=hydrogen', '--fallback-model=hydrogen-xhigh', '--think=max']);
  const args = stdout.match(/Command: (.*)/)?.[1];
  assert.match(args, /--model gemini-4-hydrogen-xhigh/);
  assert.match(args, /--plan-model gemini-4-hydrogen-xhigh/);
  assert.match(args, /--fallback-model gemini-4-hydrogen-xhigh/);
  assert.match(args, /--think xhigh/);
  assert.match(stdout, /FIXTURE_SOLVER_STARTED/);
});
