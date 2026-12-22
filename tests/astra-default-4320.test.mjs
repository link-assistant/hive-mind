/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultModels, invalidateInstalledCodexModels, resolveRuntimeDefaultModel, validateRuntimeModelName } from '../src/models/index.mjs';
import { clearRuntimeModelAliases } from '../src/models/aliases.mjs';
import { mapModelToId, resolveCodexReasoningEffort } from '../src/lib/agents/codex/runtime/options.mjs';
import { mergeModelCatalogue } from '../src/lib/models/catalogue.mjs';
import { parseArguments } from '../src/lib/cli/solve/config.mjs';
import { prepareSolveModels } from '../src/lib/cli/solve/models.mjs';
import { maybeSwitchToFallbackModel } from '../src/lib/agents/tools/runtime/retry.mjs';

const astra = 'gpt-6.3-astra';
const sol = 'gpt-6.2-sol';
const log = () => {};

test('bundled, offline, direct, provider, routed and listed Codex defaults agree', async () => {
  assert.equal(defaultModels.codex, astra);
  assert.equal(await resolveRuntimeDefaultModel('codex', { availableCodexModels: null, log }), astra);
  for (const prefix of ['', 'openai/', 'openai.']) {
    const ids = [sol, astra, 'gpt-6.2-astra'].map(id => prefix + id);
    const models = ids.map(id => ({ id }));
    const options = { useRouter: Boolean(prefix), availableModels: ids };
    assert.equal((await validateRuntimeModelName('default', 'codex', options)).mappedModel, prefix + astra);
    assert.equal((await validateRuntimeModelName('sol', 'codex', options)).mappedModel, prefix + sol);
    assert.equal(await resolveRuntimeDefaultModel('codex', { codexProvider: { models } }), prefix + astra);
    const codexProvider = { model: prefix + sol, models };
    assert.equal(await resolveRuntimeDefaultModel('codex', { codexProvider }), prefix + astra);
    assert.equal((await validateRuntimeModelName(prefix + sol, 'codex', { codexProvider })).mappedModel, prefix + sol);
    const older = { ...codexProvider, models: [{ id: prefix + 'gpt-6.4-sol' }, ...models.filter(({ id }) => id !== prefix + astra)] };
    assert.equal(await resolveRuntimeDefaultModel('codex', { codexProvider: older }), prefix + sol);
    const source = { kind: 'live', status: 'ok', id: prefix ? 'router' : 'codex-cli', models };
    assert.equal(mergeModelCatalogue({ tool: 'codex', catalogue: { sources: [source] } }).default, prefix + astra);
  }
});

test('selection respects visibility, version order, spelling and older catalogues', async () => {
  const choose = availableCodexModels => resolveRuntimeDefaultModel('codex', { availableCodexModels, log });
  assert.equal(await choose([sol, 'gpt-6-3-astra']), 'gpt-6-3-astra');
  assert.equal(await choose([sol, astra, 'gpt-6.10-astra', 'gpt-6.9-astra']), 'gpt-6.10-astra');
  assert.equal(await choose([{ id: astra, visibility: 'hide' }, sol]), sol);
  assert.equal(await choose([{ id: astra, visibility: 'hide' }]), null);
  assert.equal(await choose(['gpt-6.2-astra', sol]), sol);
  assert.equal(await choose(['gpt-6-astra']), 'gpt-6-astra');
  assert.equal(await choose(['openai/gpt-5.5']), 'openai/gpt-5.5');
  assert.equal((await validateRuntimeModelName(astra, 'codex', { availableModels: [sol] })).valid, false);
});

test('solve distinguishes the default from explicit Sol and skips unavailable implicit fallbacks', { timeout: 15000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'astra-'));
  const binary = join(home, 'codex');
  for (const [key, value] of Object.entries({ CODEX_HOME: home, CODEX_PATH: binary, HIVE_MIND_USE_ROUTER: '0' })) {
    const before = process.env[key];
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
    process.env[key] = value;
  }
  t.after(() => rm(home, { recursive: true, force: true }));
  t.after(invalidateInstalledCodexModels);
  const install = async ids => {
    invalidateInstalledCodexModels();
    await writeFile(binary, `#!/bin/sh\necho '${JSON.stringify({ models: ids.map(slug => ({ slug })) })}'\n`, { mode: 0o755 });
  };
  const prepare = async (...flags) => {
    const argv = await parseArguments(undefined, () => ['https://github.com/example/project/issues/1', '--tool', 'codex', ...flags]);
    await prepareSolveModels(argv, () => assert.fail('unexpected solve rejection'));
    return argv;
  };
  await writeFile(join(home, 'config.toml'), 'model = "gpt-6.1-sol"\n');
  await install([sol, astra, 'gpt-6.1-sol']);
  const implicit = await prepare();
  assert.equal(implicit.model, astra);
  assert.equal(implicit.fallbackModel, sol);
  assert.equal((await prepare('--model', 'default')).model, astra);
  assert.equal((await prepare('--model', 'sol')).model, sol);
  assert.equal((await prepare('--model', 'gpt-6.1-sol')).model, 'gpt-6.1-sol');
  assert.equal((await prepare('--fallback-model', 'gpt-6.1-sol')).fallbackModel, 'gpt-6.1-sol');
  await install([astra]);
  const single = await prepare();
  assert.equal(single.model, astra);
  assert.equal(single.fallbackModel, undefined);
  const retry = argv => maybeSwitchToFallbackModel({ tool: 'codex', argv, errorMessage: 'The model is at capacity. Please try a different model.' });
  assert.equal((await retry(single)).switched, false);
  await install([astra, 'gpt-6.1-sol']);
  const sparse = await prepare();
  assert.equal(sparse.fallbackModel, 'gpt-6.1-sol');
  assert.equal((await retry(sparse)).switched, true);
  assert.equal(sparse.model, 'gpt-6.1-sol');
});

test('dashed native IDs retain their spelling and live effort restrictions through launch', async t => {
  t.after(clearRuntimeModelAliases);
  const id = 'gpt-6-3-astra';
  const catalogue = { sources: [{ id: 'codex-cli', status: 'ok', models: [{ id, supportedReasoningEfforts: ['high'] }] }] };
  for (const request of ['astra', 'default', astra]) {
    const { mappedModel } = await validateRuntimeModelName(request, 'codex', { availableModels: [id] });
    assert.equal(mappedModel, id);
    assert.equal(mapModelToId(mappedModel), id);
    assert.equal(resolveCodexReasoningEffort({ model: mappedModel, think: 'off' }, { catalogue }).reasoningEffort, 'high');
  }
});

test('a successful listing with no eligible defaults never labels hidden Astra as the default', () => {
  const catalogue = { sources: [{ id: 'codex-cli', kind: 'live', status: 'ok', models: [{ id: astra, visibility: 'hide' }] }] };
  assert.equal(mergeModelCatalogue({ tool: 'codex', catalogue }).default, null);
});
