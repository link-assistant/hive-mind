/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getConfiguredCodexProvider } from '../src/models/codex-provider.mjs';
import { resolveRuntimeCodexReasoningEffort } from '../src/lib/agents/codex/runtime/reasoning.mjs';
import { validateCodexLaunchModel } from '../src/lib/agents/codex/launch-model.mjs';
import { buildModelInfoString, resolveRuntimeDefaultModel, validateRuntimeModelName } from '../src/models/index.mjs';
import { validateRuntimeModelInArgs } from '../src/lib/telegram/messages/telegram-command-args.mjs';

const target = 'https://github.com/example/project/issues/1';
const catalogue = ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'vendor/custom-coder', 'codex-auto-review'];
const nativeModels = ids => ({ models: ids.map(slug => ({ slug, display_name: slug, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] })) });

async function fixture(t, { model = 'gpt-5.6-luna', payload = nativeModels(catalogue), status = 200, envKey = 'TEST_CODEX_PROVIDER_KEY', useDefaultHome = false, configPrefix = '', stall = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'hive-codex-provider-4283-'));
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    response.writeHead(status, { 'Content-Type': 'application/json' });
    if (stall) response.write('{');
    else response.end(JSON.stringify(payload));
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}/nested/codex/v1/`;
  const codexHome = useDefaultHome ? join(home, '.codex') : join(home, 'operator');
  await mkdir(codexHome);
  const config = ['model_provider = "test.gateway"', ...(model ? [`model = ${JSON.stringify(model)}`] : []), configPrefix, '[model_providers."test.gateway"]', `base_url = ${JSON.stringify(baseUrl)}`, ...(envKey ? [`env_key = ${JSON.stringify(envKey)}`] : [])];
  await writeFile(join(codexHome, 'config.toml'), config.join('\n'));
  const env = { HOME: home, ...(useDefaultHome ? {} : { CODEX_HOME: codexHome }), TEST_CODEX_PROVIDER_KEY: 'fixture-credential' };
  return { env, requests };
}

function useFixtureEnv(t, env) {
  for (const [name, value] of Object.entries({ CODEX_HOME: undefined, HIVE_MIND_DEFAULT_MODEL: undefined, HIVE_MIND_USE_ROUTER: undefined, ...env })) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

test('uses the active TOML provider for defaults, exact IDs and aliases, with a shared authenticated GET', { timeout: 10_000 }, async t => {
  const { env, requests } = await fixture(t, { configPrefix: '[model_providers.unselected]\nbase_url = "http://127.0.0.1:1"' });
  useFixtureEnv(t, env);
  const options = { deferCodexAvailability: true };
  const [selected, explicitDefault, sol, astra, exact, unadvertised] = await Promise.all([resolveRuntimeDefaultModel('codex'), validateRuntimeModelName('default', 'codex', options), validateRuntimeModelName('sol', 'codex', options), validateRuntimeModelName('astra', 'codex', options), validateRuntimeModelName('vendor/custom-coder', 'codex', options), validateRuntimeModelName('gpt-6.2-sol', 'codex', options)]);
  assert.equal(selected, 'gpt-5.6-luna');
  assert.equal(explicitDefault.mappedModel, selected);
  assert.equal(sol.mappedModel, 'gpt-5.6-sol');
  assert.equal(astra.mappedModel, 'gpt-6-astra');
  assert.equal(exact.mappedModel, 'vendor/custom-coder');
  assert.equal(unadvertised.valid, false);
  assert.match(unadvertised.message, /not advertised by the configured Codex provider/);
  assert.deepEqual(requests, [{ method: 'GET', url: '/nested/codex/v1/models', authorization: 'Bearer fixture-credential' }]);

  const otherCredential = { ...env, TEST_CODEX_PROVIDER_KEY: 'fixture-other-credential' };
  assert.equal(await resolveRuntimeDefaultModel('codex', { env: otherCredential }), selected);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].authorization, 'Bearer fixture-other-credential');
});

test('uses an advertised default when TOML has no usable model and honors the standard home path', { timeout: 10_000 }, async t => {
  const { env, requests } = await fixture(t, { model: 'gpt-9-sol', useDefaultHome: true, envKey: null });
  assert.equal(await resolveRuntimeDefaultModel('codex', { env }), 'gpt-5.6-sol');
  const stale = await validateRuntimeModelName('gpt-9-sol', 'codex', { env, configuredModel: 'gpt-9-sol', deferCodexAvailability: true });
  assert.match(stale.message, /not advertised/);
  assert.equal(requests[0].authorization, undefined);
  const onlyCustom = await fixture(t, { model: null, payload: { data: [{ id: 'vendor/one' }] } });
  assert.equal(await resolveRuntimeDefaultModel('codex', { env: onlyCustom.env }), 'vendor/one');
});

test('keeps outage, empty catalogue and an explicit router distinct', { timeout: 10_000 }, async t => {
  const outage = await fixture(t, { status: 503 });
  assert.equal(await resolveRuntimeDefaultModel('codex', { env: outage.env }), 'gpt-5.6-luna');
  const outageOptions = { env: outage.env };
  assert.equal((await validateRuntimeModelName('default', 'codex', outageOptions)).mappedModel, 'gpt-5.6-luna');
  assert.equal((await validateRuntimeModelName('gpt-5.6-luna', 'codex', outageOptions)).valid, true);
  assert.match((await validateRuntimeModelName('sol', 'codex', outageOptions)).message, /endpoint is unavailable/);

  const empty = await fixture(t, { payload: { models: [] } });
  assert.equal(await resolveRuntimeDefaultModel('codex', { env: empty.env }), null);
  assert.equal((await validateRuntimeModelName('gpt-5.6-luna', 'codex', { env: empty.env })).valid, false);

  const router = await fixture(t);
  const getCatalogue = async ({ sourceIds }) => {
    assert.deepEqual(sourceIds, ['router']);
    return { catalogue: { sources: [{ id: 'router', status: 'ok', models: [{ id: 'gpt-6.2-sol' }] }] } };
  };
  assert.equal(await resolveRuntimeDefaultModel('codex', { env: router.env, useRouter: true, getCatalogue }), 'gpt-6.2-sol');
  const routed = await validateRuntimeModelName('sol', 'codex', { env: { ...router.env, HIVE_MIND_USE_ROUTER: '1' }, getCatalogue });
  assert.equal(routed.mappedModel, 'gpt-6.2-sol');
  assert.deepEqual(router.requests, []);
});

test('bounds discovery even when the response body stalls', { timeout: 10_000 }, async t => {
  const { getConfiguredCodexProvider } = await import('../src/models/codex-provider.mjs');
  const { env, requests } = await fixture(t, { stall: true });
  assert.deepEqual(await getConfiguredCodexProvider({ env, timeoutMs: 200 }), { model: 'gpt-5.6-luna', models: null });
  assert.equal(requests.length, 1);
});

test('Telegram sends concrete provider models and rejects an unadvertised model or fallback before launch', { timeout: 10_000 }, async t => {
  const { env, requests } = await fixture(t);
  useFixtureEnv(t, env);

  const omitted = [target, '--think', 'xhigh', '--tool', 'codex'];
  assert.equal(await validateRuntimeModelInArgs(omitted, 'codex'), null);
  assert.deepEqual(omitted.slice(-4), ['--model', 'gpt-5.6-luna', '--fallback-model', 'gpt-5.6-sol']);

  const alias = [target, '-m', 'sol', '--fallback-model=astra'];
  assert.equal(await validateRuntimeModelInArgs(alias, 'codex'), null);
  assert.deepEqual(alias, [target, '-m', 'gpt-5.6-sol', '--fallback-model=gpt-6-astra']);

  const defaults = [target, '--worker-model=default'];
  assert.equal(await validateRuntimeModelInArgs(defaults, 'codex'), null);
  assert.deepEqual(defaults, [target, '--worker-model=gpt-5.6-luna', '--fallback-model', 'gpt-5.6-sol']);

  const invalid = [target, '--model=gpt-6.2-sol'];
  assert.match(await validateRuntimeModelInArgs(invalid, 'codex'), /not advertised/);
  const badFallback = [target, '--model=sol', '--fallback-model', 'gpt-5.5'];
  assert.match(await validateRuntimeModelInArgs(badFallback, 'codex'), /not advertised/);
  assert.deepEqual(badFallback, [target, '--model=sol', '--fallback-model', 'gpt-5.5']);

  for (const [tool, model] of [
    ['codex', 'formal-ai'],
    ['claude', 'opus'],
  ]) {
    const unchanged = [target, '--model', model];
    assert.equal(await validateRuntimeModelInArgs(unchanged, tool), null);
    assert.deepEqual(unchanged, [target, '--model', model]);
  }
  // The only advertised tier is also the minimum, even when it is high.
  for (const flags of [[], ['--think=default'], ['--think=minimum']]) {
    const antigravity = [target, '--model', 'hydrogen', ...flags];
    assert.equal(await validateRuntimeModelInArgs(antigravity, 'antigravity', { availableModels: ['gemini-4-hydrogen-high'] }), null);
    assert.deepEqual(antigravity, [target, '--model', 'gemini-4-hydrogen-high', ...flags]);
  }
  const routed = [target, '--use-router'];
  assert.equal(await validateRuntimeModelInArgs(routed, 'codex'), null);
  assert.deepEqual(routed, [target, '--use-router']);
  assert.equal(requests.length, 1);
});

test('Telegram passes safe model options through the hive parser when the provider has only one model', { timeout: 10_000 }, async t => {
  const { getLinoYargsFactory } = await import('../src/lib/cli/arguments.mjs');
  const { createYargsConfig } = await import('../src/lib/cli/hive/config.mjs');
  const { parseArgsWithYargs } = await import('../src/lib/telegram/solve/command.mjs');
  const { env } = await fixture(t, { payload: nativeModels(['gpt-5.6-luna']) });
  useFixtureEnv(t, env);
  const args = ['https://github.com/example/project', '--tool', 'codex'];
  assert.equal(await validateRuntimeModelInArgs(args, 'codex'), null);
  const parsed = await parseArgsWithYargs(args, getLinoYargsFactory(), createYargsConfig);
  assert.equal(parsed.model, 'gpt-5.6-luna');
  assert.equal(parsed.fallbackModel, parsed.model);
});

test('Docker admission trusts the active provider and Telegram split passes only its supported flags', { timeout: 10_000 }, async t => {
  const { getLinoYargsFactory } = await import('../src/lib/cli/arguments.mjs');
  const { createYargsConfig } = await import('../src/lib/cli/tasks/config.mjs');
  const { parseArgsWithYargs } = await import('../src/lib/telegram/solve/command.mjs');
  const { planToolProviderProjection } = await import('../src/lib/agents/tools/runtime/provider-projection.mjs');
  const { env, requests } = await fixture(t);
  const args = [target, '--split', '--tool', 'codex', '-m', 'astra'];
  assert.equal(await validateRuntimeModelInArgs(args, 'codex', { env, includeFallback: false }), null);
  const parsed = await parseArgsWithYargs(args, getLinoYargsFactory(), createYargsConfig);
  assert.equal(parsed.model, 'gpt-6-astra');

  const options = { image: 'example/task:fixture', env, run: () => assert.fail('a custom model must not trigger the stock image probe') };
  assert.equal(await validateCodexLaunchModel({ ...options, model: parsed.model }), null);
  assert.match(await validateCodexLaunchModel({ ...options, model: 'gpt-6.2-sol' }), /not advertised/);
  const projected = await planToolProviderProjection({ tool: 'codex', env });
  assert.deepEqual(projected.envNames, ['TEST_CODEX_PROVIDER_KEY']);
  assert.match(projected.copies[0].content, /model_provider = "test.gateway"/u);
  assert.equal(requests.length, 1);
});

test('solve parses omitted and explicit models before cloning and retries only advertised fallbacks', { timeout: 15_000 }, async t => {
  const { parseArguments } = await import('../src/lib/cli/solve/config.mjs');
  const { prepareSolveModels } = await import('../src/lib/cli/solve/models.mjs');
  const { maybeSwitchToFallbackModel } = await import('../src/lib/agents/tools/runtime/retry.mjs');
  const { resolveRuntimeCodexReasoningEffort } = await import('../src/lib/agents/codex/runtime/reasoning.mjs');
  const { env } = await fixture(t, { payload: nativeModels(catalogue.filter(id => id.startsWith('gpt-5.6'))) });
  useFixtureEnv(t, env);
  const parse = (...flags) => parseArguments(undefined, () => [target, '--tool', 'codex', '--think', 'xhigh', ...flags]);
  const noExit = () => assert.fail('model should pass solve preflight');

  const defaults = await parse();
  await prepareSolveModels(defaults, noExit);
  assert.equal(defaults.model, 'gpt-5.6-luna');
  assert.equal(defaults.fallbackModel, 'gpt-5.6-sol');
  assert.equal((await resolveRuntimeCodexReasoningEffort(defaults, { getCatalogue: () => assert.fail('should use the configured provider capabilities') })).reasoningEffort, 'high');

  const selectedDefault = await parse('--model', 'default');
  await prepareSolveModels(selectedDefault, noExit);
  assert.equal(selectedDefault.model, defaults.model);

  const explicit = await parse('--model', 'sol', '--fallback-model', 'terra');
  await prepareSolveModels(explicit, noExit);
  assert.equal(explicit.model, 'gpt-5.6-sol');
  assert.equal(explicit.fallbackModel, 'gpt-5.6-terra');

  for (const argv of [defaults, selectedDefault, explicit]) {
    const report = buildModelInfoString({ tool: 'codex', requestedModel: argv.originalModel, modelInfo: { id: argv.model } });
    assert.doesNotMatch(report, /Requested:|⚠️/u);
  }

  const invalid = await parse('--model', 'gpt-6.2-sol');
  const exits = [];
  await prepareSolveModels(invalid, (...args) => exits.push(args));
  assert.deepEqual(exits, [[1, 'Invalid model name']]);

  const capacityError = 'The model is at capacity. Please try a different model.';
  const tryFallback = argv => maybeSwitchToFallbackModel({ tool: 'codex', argv, errorMessage: capacityError });
  assert.equal((await tryFallback(defaults)).switched, true);
  assert.equal(defaults.model, 'gpt-5.6-sol');
  assert.match(buildModelInfoString({ tool: 'codex', requestedModel: defaults.originalModel, modelInfo: { id: defaults.model } }), /Requested: .*gpt-5.6-luna[\s\S]*⚠️/u);
  assert.equal((await tryFallback(defaults)).switched, true);
  assert.equal(defaults.model, 'gpt-5.6-terra');
  assert.equal((await tryFallback(defaults)).switched, false);
  assert.equal((await tryFallback(explicit)).switched, true);
  assert.equal((await tryFallback(explicit)).switched, false);
});

test('configured endpoints can restrict the effort of a legacy model even in the native format', { timeout: 10000 }, async t => {
  const model = 'gpt-6-sol';
  const { env } = await fixture(t, { model, payload: nativeModels([model]) });
  const provider = await getConfiguredCodexProvider({ env });
  const settings = await resolveRuntimeCodexReasoningEffort({ model, think: 'off', _codexProvider: provider });
  assert.equal(settings.reasoningEffort, 'low');
});

test('solve prefers the latest visible Astra over provider and standalone pins and preserves explicit choices', { timeout: 10000 }, async t => {
  const { parseArguments } = await import('../src/lib/cli/solve/config.mjs');
  const pin = 'gpt-6.1-sol';
  const ids = [pin, 'gpt-6.2-sol', 'gpt-6.3-astra'];
  const { env } = await fixture(t, { model: pin, payload: nativeModels(ids) });
  useFixtureEnv(t, env);
  const parse = (...flags) => parseArguments(undefined, () => [target, '--tool', 'codex', ...flags]);
  const { prepareSolveModels } = await import('../src/lib/cli/solve/models.mjs');
  const solve = async (...flags) => {
    const argv = await parse(...flags);
    await prepareSolveModels(argv, () => assert.fail('model should pass solve preflight'));
    return argv.model;
  };
  assert.equal(await resolveRuntimeDefaultModel('codex'), 'gpt-6.3-astra');
  assert.equal(await solve(), 'gpt-6.3-astra');
  assert.equal(await solve('--model', pin), pin);
  assert.equal(await solve('--model', 'sol'), 'gpt-6.2-sol');
  const args = [target, '--tool', 'codex'];
  assert.equal(await validateRuntimeModelInArgs(args, 'codex'), null);
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.3-astra');

  await writeFile(join(env.CODEX_HOME, 'config.toml'), `model = "${pin}"\n[model_providers.inactive]\nbase_url = "https://example.invalid"`);
  for (const [flags, expected] of [
    [[], 'gpt-6.3-astra'],
    [['--model', pin], pin],
    [['--model', 'sol'], 'gpt-6.2-sol'],
  ]) {
    const argv = await parse(...flags);
    const result = await validateRuntimeModelName(argv.model, 'codex', { availableModels: ids, configuredModel: argv._configuredProviderModel });
    assert.equal(result.mappedModel, expected);
  }
  const older = { availableCodexModels: ids.slice(0, 2), log: () => {} };
  assert.equal(await resolveRuntimeDefaultModel('codex', older), pin);
  assert.equal(await resolveRuntimeDefaultModel('codex', { ...older, useRouter: true }), 'gpt-6.2-sol');
  assert.equal(await resolveRuntimeDefaultModel('codex', { availableCodexModels: [...ids, 'gpt-6.4-astra'], configuredModel: pin }), 'gpt-6.4-astra');
});

test('Telegram honors deployment and user choices ahead of Astra and the provider fallback', { timeout: 10000 }, async t => {
  const { env } = await fixture(t, { model: 'glm', payload: nativeModels(['glm', 'other', 'gpt-6.3-astra', 'gpt-6.4-astra']) });
  const provider = await getConfiguredCodexProvider({ env });
  provider.models.push({ id: 'gpt-6.5-astra', visibility: 'hide' });
  assert.equal(await resolveRuntimeDefaultModel('codex', { codexProvider: provider }), 'gpt-6.4-astra');
  const deploy = { env: { ...env, HIVE_MIND_DEFAULT_MODEL: 'other' }, codexProvider: provider, includeFallback: false };
  for (const flags of [[], ['--worker-model=default'], ['-m', 'glm']]) {
    const args = [target, ...flags];
    assert.equal(await validateRuntimeModelInArgs(args, 'codex', deploy), null);
    assert.deepEqual(args.slice(1), flags.length ? flags.map(flag => flag.replace('default', 'other')) : ['--model', 'other']);
  }
  const onlyGlm = { ...provider, models: [{ id: 'first' }, { id: 'glm' }] };
  assert.equal(await resolveRuntimeDefaultModel('codex', { codexProvider: onlyGlm }), 'glm');
  assert.match(await validateRuntimeModelInArgs([target], 'codex', { ...deploy, codexProvider: onlyGlm }), /other.*not advertised/);
  const local = [target, '--', '--model', 'prompt'];
  assert.equal(await validateRuntimeModelInArgs(local, 'codex', { env: { HIVE_MIND_DEFAULT_MODEL: 'gpt-6.1-sol' }, codexProvider: null }), null);
  assert.deepEqual(local, [target, '--model', 'gpt-6.1-sol', '--', '--model', 'prompt']);
});

test('a provider error envelope cannot authorize partial models on HTTP 200', async t => {
  const { env } = await fixture(t, { payload: { ...nativeModels(catalogue), error: { message: 'unavailable' } } });
  assert.equal((await getConfiguredCodexProvider({ env })).models, null);
});
test('configured fallback ignores cycles without retrying a previously attempted model', async () => {
  const { selectConfiguredCodexFallback } = await import('../src/models/codex-selection.mjs');
  let reads = 0;
  const chain = {
    get a() {
      assert.ok(++reads <= 1);
      return 'b';
    },
    b: 'a',
  };
  assert.equal(selectConfiguredCodexFallback({ models: [{ id: 'c' }] }, 'a', [], chain), 'c');
});
test('failed CLI catalogues are discarded and a fresh probe can recover', async t => {
  const { getInstalledCodexModels, invalidateInstalledCodexModels } = await import('../src/models/index.mjs');
  const original = process.env.CODEX_PATH;
  const home = await mkdtemp(join(tmpdir(), 'cli-models-'));
  const binary = join(home, 'codex');
  t.after(async () => {
    invalidateInstalledCodexModels();
    if (original === undefined) delete process.env.CODEX_PATH;
    else process.env.CODEX_PATH = original;
    await rm(home, { recursive: true, force: true });
  });
  process.env.CODEX_PATH = binary;
  invalidateInstalledCodexModels();
  const install = payload => writeFile(binary, "#!/bin/sh\necho '" + JSON.stringify(payload) + "'\n", { mode: 0o700 });
  await install({ error: 'partial', models: [{ slug: 'unconfirmed' }] });
  assert.equal(await getInstalledCodexModels(), null);
  await install({ models: [{ slug: 'verified' }] });
  assert.deepEqual(await getInstalledCodexModels(), ['verified']);
});
