import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { PassThrough } from 'node:stream';

export const hydrogen = {
  id: 'gemini-4-hydrogen',
  name: 'Gemini 4 Hydrogen',
  canonical_model_id: 'google/gemini-4-hydrogen',
  limit: { context: 1_048_576, output: 65_536 },
  knowledge: '2026-03',
  cost: { input: 1.5, output: 7.5, cache_read: 0.075 },
};
export const planner = { id: 'gemini-planner', name: 'Gemini Planner', cost: { input: 2, output: 8, cache_read: 0.1, reasoning: 12 } };

export const mockModelsDev = t =>
  t.mock.method(https, 'get', (url, options, onResponse) => {
    assert.equal(url, 'https://models.dev/api.json');
    assert.equal(options.headers['Accept-Encoding'], 'gzip');
    process.nextTick(() => {
      const response = new PassThrough();
      response.statusCode = 200;
      onResponse(response);
      response.end(
        JSON.stringify({
          proxy: { name: 'Proxy', models: { [hydrogen.id]: { ...hydrogen, name: 'Proxy alias', cost: { input: 9, output: 9, cache_read: 9 } } } },
          google: { name: 'Google', models: { [hydrogen.id]: hydrogen, [planner.id]: planner } },
        })
      );
    });
    return new EventEmitter();
  });
