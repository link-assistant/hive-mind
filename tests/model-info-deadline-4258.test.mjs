/**
 * @hive-mind-test-suite default
 *
 * The models.dev request behind the vision-capability check had no deadline. On a CI runner
 * where models.dev stalled, `solve --only-prepare-command` printed everything and then stayed
 * alive until tests/solve-dry-run-4161 killed it after 30 s (exit 143). These tests hold a
 * real local HTTP connection open and check that the fetcher gives up on its own.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { fetchModelsDevApi, MODELS_DEV_TIMEOUT_MS } from '../src/lib/models/info.mjs';

const sockets = new Set();
const server = http.createServer((req, res) => {
  if (req.url === '/gzip' || req.url === '/invalid-gzip') {
    res.writeHead(200, { 'content-encoding': 'gzip' });
    res.end(req.url === '/gzip' ? gzipSync(JSON.stringify({ accepted: req.headers['accept-encoding'] })) : 'invalid');
    return;
  }
  if (req.url === '/stall-headers') return; // never answers
  if (req.url === '/stall-body') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"anthropic":'); // starts the body, never finishes it
    return;
  }
  if (req.url === '/error') {
    res.writeHead(503);
    res.end('unavailable');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ anthropic: { name: 'Anthropic', models: { 'claude-x': { modalities: { input: ['text', 'image'] } } } } }));
});
server.on('connection', socket => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => {
  for (const socket of sockets) socket.destroy();
  server.close();
});

const fetchFrom = (path, timeoutMs = 300) => fetchModelsDevApi({ get: http.get, url: `${base}${path}`, timeoutMs });

test('a server that never answers is abandoned at the deadline', { timeout: 5_000 }, async () => {
  const started = Date.now();
  await assert.rejects(fetchFrom('/stall-headers'), /did not answer within 300 ms/);
  assert.ok(Date.now() - started < 2_000, 'rejected near the deadline, not later');
});

test('a body that stops mid-way is abandoned at the deadline too', { timeout: 5_000 }, async () => {
  await assert.rejects(fetchFrom('/stall-body'), /did not answer within 300 ms/);
});

test('an HTTP error is a failure, not a parse attempt', { timeout: 5_000 }, async () => {
  await assert.rejects(fetchFrom('/error'), /HTTP 503/);
});

test('a complete answer is parsed', { timeout: 5_000 }, async () => {
  const data = await fetchFrom('/ok', 2_000);
  assert.deepEqual(data.anthropic.models['claude-x'].modalities.input, ['text', 'image']);
});

test('requests and parses a compressed catalogue within the same deadline', { timeout: 5_000 }, async () => {
  assert.deepEqual(await fetchFrom('/gzip', 2_000), { accepted: 'gzip' });
  await assert.rejects(fetchFrom('/invalid-gzip', 2_000), { code: 'Z_DATA_ERROR' });
});

test('a get that throws at once rejects at once and leaves no timer behind', { timeout: 5_000 }, async () => {
  const started = Date.now();
  const get = () => {
    throw new Error('Unexpected network request: models.dev');
  };
  await assert.rejects(fetchModelsDevApi({ get, timeoutMs: 60_000 }), /Unexpected network request/);
  assert.ok(Date.now() - started < 1_000);
});

test('the default deadline is bounded and below the 30 s dry-run test budget', () => {
  assert.ok(MODELS_DEV_TIMEOUT_MS > 0 && MODELS_DEV_TIMEOUT_MS < 30_000, String(MODELS_DEV_TIMEOUT_MS));
});
