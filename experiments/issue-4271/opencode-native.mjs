#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { buildOpenCodePrivateConfig, configureOpenCodeTask } from '../../src/lib/agents/opencode/task-config.mjs';

const [, , executable, legacyExecutable] = process.argv;
assert.ok(executable, 'Pass the OpenCode 2.x executable and optionally the 1.x executable.');
const root = await mkdtemp(path.join(os.tmpdir(), 'hive-opencode-native-'));
const config = path.join(root, 'config', 'opencode');
const data = path.join(root, 'data', 'opencode');
const cwd = path.join(root, 'repo');
const env = {
  PATH: process.env.PATH,
  HOME: root,
  XDG_CONFIG_HOME: path.dirname(config),
  XDG_DATA_HOME: path.dirname(data),
  XDG_STATE_HOME: path.join(root, 'state'),
  XDG_CACHE_HOME: path.join(root, 'cache'),
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  OPENCODE_DISABLE_AUTOCOMPACT: '1',
  SYNTHETIC_OPENCODE_KEY: 'hive-mind-opencode-test-key',
};

const requests = [];
const server = createServer(async (req, res) => {
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    requests.push({ url: req.url, model: parsed.model, authorization: req.headers.authorization, marker: req.headers['x-hive-fixture'] });
    const headers = { 'content-type': 'text/event-stream' };
    const base = { id: 'synthetic-request', object: 'chat.completion.chunk', created: 1, model: parsed.model };
    res.writeHead(200, headers);
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture response' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

async function run(command, args, stdin = '', options = {}) {
  const child = spawn(command, args, { cwd, env: { ...env, ...options }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000 });
  const result = once(child, 'close');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk));
  child.stdin.on('error', () => {});
  child.stdin.end(stdin);
  const [code] = await result;
  assert.equal(code, 0, `${path.basename(command)} ${args.join(' ')} failed\n${stdout}\n${stderr}`);
  return stdout;
}

async function runTask(command, { legacy = false, session, model = 'fixture/fixture-model', options = {} } = {}) {
  const args = [...(legacy ? [] : ['--standalone']), 'run', '--format', 'json', '--model', model, ...(session ? ['--session', session] : [])];
  const output = await run(command, args, 'Reply briefly.', { ...(legacy ? {} : { OPENCODE_CONFIG_CONTENT: buildOpenCodePrivateConfig() }), ...options });
  const records = output
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line));
  assert.ok(
    records.some(record => record.type === 'text' && record.part?.text === 'fixture response'),
    output
  );
  assert.ok(
    records.some(record => record.type === 'step_finish'),
    output
  );
  const sessionId = records.find(record => record.sessionID)?.sessionID;
  assert.ok(sessionId, output);
  if (session) assert.equal(sessionId, session);
  return sessionId;
}

try {
  await Promise.all([mkdir(config, { recursive: true }), mkdir(data, { recursive: true }), mkdir(cwd)]);
  const configurationFile = path.join(config, 'opencode.json');
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
  const models = { 'fixture-model': { name: 'Local fixture model', limit: { context: 16384, output: 1024 } } };
  await writeFile(
    configurationFile,
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      model: 'fixture/fixture-model',
      small_model: 'fixture/fixture-model',
      provider: {
        fixture: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Local fixture',
          options: { baseURL, apiKey: '{env:SYNTHETIC_OPENCODE_KEY}' },
          models,
        },
      },
      agent: { title: { disable: true }, summary: { disable: true } },
    })
  );
  const credentials = JSON.stringify({ openai: { type: 'api', key: 'synthetic-legacy-key' } });
  const legacyCredentials = path.join(data, 'auth.json');
  await writeFile(legacyCredentials, credentials, { mode: 0o600 });
  const legacySession = legacyExecutable ? await runTask(legacyExecutable, { legacy: true }) : undefined;
  if (legacySession) console.log('OpenCode 1.x used the custom provider and created a session.');
  const auth = await run(executable, ['--standalone', 'auth', 'list']);
  assert.match(auth, /OpenAI\s+API key\s+stored/u);
  assert.equal(await readFile(legacyCredentials, 'utf8'), credentials);
  console.log('OpenCode 2.x imported the legacy credentials without modifying auth.json.');
  const session = await runTask(executable, { session: legacySession });
  assert.ok(requests.length, 'The legacy provider intercepted an actual model request.');
  const firstNativeRequest = requests.length;
  const providerKey = path.join(config, 'key');
  await writeFile(providerKey, env.SYNTHETIC_OPENCODE_KEY, { mode: 0o600 });
  await writeFile(
    configurationFile,
    JSON.stringify({
      model: { providerID: 'fixture', model: 'fixture-model' },
      providers: {
        fixture: {
          package: '@ai-sdk/openai-compatible',
          name: 'Local fixture',
          settings: { baseURL, apiKey: `{file:${providerKey}}` },
          headers: { 'x-hive-fixture': 'native-provider' },
          models,
        },
      },
      agent: { title: { disable: true }, summary: { disable: true } },
    })
  );
  await runTask(executable, { session });
  assert.ok(requests.slice(firstNativeRequest).some(request => request.marker === 'native-provider'));
  console.log('OpenCode 2.x resumed the existing session and used the custom provider and credential with both config formats.');
  assert.ok(requests.length >= 2);
  assert.ok(requests.every(request => request.url === '/v1/chat/completions' && request.model === 'fixture-model' && request.authorization === `Bearer ${env.SYNTHETIC_OPENCODE_KEY}`));

  const routerModel = 'router-fixture/fixture-model';
  const routerKey = 'synthetic-router-token';
  for (const [command, legacy, prefix] of [...(legacyExecutable ? [[legacyExecutable, true, '/v1']] : []), [executable, false, '/v1'], [executable, false, '/api/services/openai/v1']]) {
    const options = { OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}${prefix}`, OPENAI_API_KEY: routerKey };
    const model = configureOpenCodeTask({ env: options, model: routerModel, routed: true, native: !legacy });
    assert.ok(!options.OPENCODE_CONFIG_CONTENT.includes(routerKey));
    const beforeRouter = requests.length;
    await runTask(command, { legacy, model, options });
    assert.ok(requests.length > beforeRouter);
    assert.ok(requests.slice(beforeRouter).every(request => request.url === `${prefix}/chat/completions` && request.model === routerModel && request.authorization === `Bearer ${routerKey}`));
  }
  console.log('OpenCode used the Router URL and task token with the exact catalogue model ID.');
} finally {
  server.close();
  await rm(root, { force: true, recursive: true });
}
