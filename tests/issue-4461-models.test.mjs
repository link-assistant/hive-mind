/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { loadModelCatalogue, writeModelCatalogueCache, resolveModelCatalogueCachePath, readModelCatalogueCache, openRouterCatalogueSession, isModelCatalogueEntryFresh } from '../src/lib/models/catalogue.mjs';
import { describeCatalogueSources } from '../src/lib/models/catalogue-render.mjs';
import { assertTokenFreeUrl } from '../src/lib/models/catalogue-sources.mjs';
import { fetchModelsDevApi } from '../src/lib/models/info.mjs';
import { recordObservedModel, getLatestObservedModelFor, resetObservedModels } from '../src/lib/models/observed-models.mjs';
import { applyGeminiFamilyPricingTier } from '../src/lib/models/pricing-tier.mjs';

async function state(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'models-4461-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  return { HOME: dir, HIVE_MIND_STATE_DIR: dir };
}
test('reject billable paths after URL normalization without echoing credentials', () => {
  for (const path of ['V1/%6dessages/', 'chat//completions/', 'responses%2F', 'x:generateContent/'])
    assert.throws(
      () => assertTokenFreeUrl('https://example.org/' + path + '?key=canary'),
      e => /billable/.test(e.message) && !e.message.includes('canary')
    );
});
test('cache preserves last good models on malformed and rejected refresh', async t => {
  const env = await state(t);
  const load = router => loadModelCatalogue({ env, sourceIds: ['router'], refresh: true, openRouter: async () => ({ available: false }), fetchers: { router } });
  await load(async () => ({ status: 'ok', models: [{ id: 'cached' }] }));
  for (const reader of [
    async () => {
      throw Error('canary');
    },
    async () => ({ status: 'ok', models: [null] }),
  ]) {
    const answer = await load(reader);
    assert.equal(answer.sources[0].stale, true);
    assert.equal(answer.sources[0].models[0].id, 'cached');
    assert.doesNotMatch(JSON.stringify(answer), /canary/);
    assert.match(describeCatalogueSources(answer)[0].text, /stale/);
  }
});
test('ignore malformed cache containers, future timestamps and preexisting temporary links', async t => {
  const env = await state(t);
  const cache = await readModelCatalogueCache({ env });
  const path = resolveModelCatalogueCachePath(env);
  const other = join(env.HOME, 'other');
  await fs.writeFile(other, 'keep');
  await fs.symlink(other, path + '.tmp');
  await writeModelCatalogueCache({ ...cache, entries: 'bad' }, { env });
  assert.equal(await fs.readFile(other, 'utf8'), 'keep');
  assert.deepEqual((await readModelCatalogueCache({ env })).entries, {});
  assert.equal(isModelCatalogueEntryFresh({ fetchedAt: new Date(15000).toISOString() }, { now: 1 }), false);
});
test('router release is scoped to issued token and unverified revocation warns safely', async () => {
  const messages = [];
  const session = await openRouterCatalogueSession({ env: {}, acquire: async () => ({ token: 'canary', tokenId: 'lease' }), release: async ({ expectedTokenId }) => ({ revoked: expectedTokenId !== 'lease' }), log: m => messages.push(m) });
  await session.close();
  assert.match(messages.join(), /revocation/);
  assert.doesNotMatch(messages.join(), /canary/);
});
test('model info requires complete HTTP success without an error envelope', async () => {
  for (const [statusCode, complete, data] of [
    [302, true, '{}'],
    [undefined, true, '{}'],
    [200, false, '{}'],
    [200, true, '{"error":"denied"}'],
  ]) {
    const get = (_url, _opts, cb) => {
      cb(Object.assign(Readable.from([data]), { statusCode, complete }));
      return new EventEmitter();
    };
    await assert.rejects(fetchModelsDevApi({ get, timeoutMs: 500 }));
  }
});
test('synthetic and subagent events cannot confirm the requested main model', () => {
  resetObservedModels();
  assert.equal(recordObservedModel({ modelId: '<synthetic>' }), false);
  recordObservedModel({ modelId: 'sub', requestedModel: 'alias', fromSubagent: true });
  assert.equal(getLatestObservedModelFor('alias'), null);
});
test('unsupported compaction clears previous applied settings', async () => {
  const argv = { _compaction: { fraction: 1 } };
  const result = await applyGeminiFamilyPricingTier({ tool: 'unsupported', argv });
  assert.equal(result.result, null);
  assert.deepEqual(argv._compaction, {});
});
