/** Run against an installed stock Codex with a local synthetic Responses provider. */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const source = process.env.HIVE_MOUNT_TEST_HIVE_SOURCE ? pathToFileURL(`${process.env.HIVE_MOUNT_TEST_HIVE_SOURCE}/`) : new URL('../../src/', import.meta.url);
const { codexStatePaths, linkCodexTaskAudit, linkCodexTaskAuth, prepareCodexOperatorAuth } = await import(new URL('codex-state/shared.mjs', source));
const { CODEX_SESSION_DIRECTORIES } = await import(new URL('lib/agents/codex/sessions.mjs', source));
const { dockerCodexExecutionHome, prepareCodexRolloutAliases } = await import(new URL('lib/agents/codex/task-scope.mjs', source));
const { migrateLegacyCodexRolloutPaths } = await import(new URL('codex-state/migrate-rollout-paths.mjs', source));
const { planToolProviderProjection } = await import(new URL('lib/agents/tools/runtime/provider-projection.mjs', source));

const codex = process.argv[2] || 'codex';
const imageWrapper = process.argv.includes('--image-wrapper');
const run = promisify(execFile);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-stock-codex-'));
const operator = path.join(root, '.codex');
const task = dockerCodexExecutionHome(root);
const state = codexStatePaths(root);
let providerRequest;
const provider = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (!request.url.endsWith('/responses')) {
    response.writeHead(404);
    response.end();
    return;
  }
  if (chunks.length > 0) providerRequest = { model: JSON.parse(Buffer.concat(chunks).toString()).model, authorization: request.headers.authorization };
  response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
  for (const [type, value] of [
    ['response.created', { response: { id: 'synthetic-response' } }],
    ['response.output_item.done', { item: { type: 'message', role: 'assistant', id: 'synthetic-message', content: [{ type: 'output_text', text: 'synthetic reply' }] } }],
    ['response.completed', { response: { id: 'synthetic-response', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }],
  ]) {
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
  }
  response.end();
});
const env = { PATH: process.env.PATH, HOME: root, CODEX_SQLITE_HOME: state.sqlite, CODEX_HOME: operator, NO_PROXY: '127.0.0.1' };
const options = { cwd: root, env, timeout: 30_000 };

async function login(home, key) {
  const child = spawn(codex, ['login', '--with-api-key'], { ...options, env: { ...env, CODEX_HOME: home }, stdio: ['pipe', 'ignore', 'inherit'] });
  child.stdin.end(key);
  assert.deepEqual(await once(child, 'exit'), [0, null]);
}

try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  await prepareCodexOperatorAuth(operator, state.auth);
  await fs.mkdir(state.sqlite);
  for (const name of CODEX_SESSION_DIRECTORIES) await fs.mkdir(path.join(operator, name));
  await prepareCodexRolloutAliases(root, operator);
  await linkCodexTaskAuth(task, state.auth);
  const audit = await linkCodexTaskAudit(task, state.audit);
  await login(operator, 'synthetic-operator-key');
  if (!imageWrapper) await prepareCodexOperatorAuth(operator, state.auth);
  const credential = path.join(state.auth, 'auth.json');
  const firstInode = (await fs.stat(credential)).ino;
  await login(task, 'synthetic-task-key');
  await linkCodexTaskAuth(task, state.auth, { verifyOnly: true });
  assert.notEqual((await fs.stat(credential)).ino, firstInode);
  assert.equal((await fs.stat(path.join(operator, 'auth.lock'))).ino, (await fs.stat(path.join(task, 'auth.lock'))).ino);
  assert.equal(JSON.parse(await fs.readFile(path.join(operator, 'auth.json'), 'utf8')).OPENAI_API_KEY, 'synthetic-task-key');
  // The operator may have set routing defaults for new tasks.
  const logoutEnvs = imageWrapper
    ? [
        { ...env, HIVE_MIND_USE_ROUTER: '1' },
        { ...env, HIVE_MIND_USE_ROUTER: '1', HIVE_MIND_ROUTER_TOKEN: 'synthetic-external-router-token' },
      ]
    : [{ ...env, CODEX_HOME: state.auth }];
  for (const logoutEnv of logoutEnvs) {
    await run(codex, ['logout'], { ...options, env: logoutEnv });
    await assert.rejects(fs.stat(credential), { code: 'ENOENT' });
    assert.ok((await fs.lstat(path.join(operator, 'auth.json'))).isSymbolicLink());
    assert.ok((await fs.lstat(path.join(task, 'auth.json'))).isSymbolicLink());
    await login(task, 'synthetic-task-key');
  }

  const providerUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  const providerConfig = `model = "gpt-5.4"\nopenai_base_url = "${providerUrl}"\n[features]\nmemories = false\nexternal_agent_memory_import = false\nplugins = false\nremote_plugin = false\napps = false\n`;
  await fs.writeFile(path.join(task, 'config.toml'), providerConfig);
  const command = run(codex, ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', 'synthetic prompt'], { ...options, env: { ...env, CODEX_HOME: task } });
  command.child.stdin.end();
  const result = await command;
  assert.match(result.stdout, /synthetic reply/u);
  const thread = result.stdout
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .find(event => event.type === 'thread.started');
  const sqliteFile = path.join(state.sqlite, 'state_5.sqlite');
  const db = new DatabaseSync(sqliteFile, { readOnly: true });
  const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(thread.thread_id);
  db.close();
  assert.ok(row.rollout_path.startsWith(`${task}/sessions/`));
  await fs.writeFile(path.join(task, 'generated_images', 'synthetic-output'), 'audit fixture');
  await fs.rm(task, { recursive: true, force: true });
  await prepareCodexRolloutAliases(root, operator);
  assert.match(await fs.readFile(row.rollout_path, 'utf8'), /synthetic reply/u);
  assert.equal((await fs.readdir(state.audit)).length, 1);
  assert.equal(await fs.readFile(path.join(audit, 'generated_images', 'synthetic-output'), 'utf8'), 'audit fixture');

  await fs.writeFile(path.join(operator, 'config.toml'), providerConfig);
  const resumeThread = async prompt => {
    const resume = run(codex, ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', 'resume', thread.thread_id, prompt], options);
    resume.child.stdin.end();
    assert.match((await resume).stdout, /synthetic reply/u);
  };
  await resumeThread('verify shared rollout');

  // An upgraded SQLite database can still refer to the former task home.
  const legacyRolloutPath = path.join(root, '.hive-mind', 'codex-execution', path.relative(task, row.rollout_path));
  const migratedDb = new DatabaseSync(sqliteFile);
  migratedDb.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(legacyRolloutPath, thread.thread_id);
  migratedDb.close();
  assert.equal(await migrateLegacyCodexRolloutPaths(root), 1);
  assert.equal(await migrateLegacyCodexRolloutPaths(root), 0);
  await resumeThread('verify migrated rollout');
  const resumedDb = new DatabaseSync(sqliteFile, { readOnly: true });
  const updated = resumedDb.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(thread.thread_id);
  resumedDb.close();
  assert.equal(await fs.realpath(updated.rollout_path), await fs.realpath(row.rollout_path));
  console.log('Stock Codex shared atomic auth replacement, SQLite indexing, rollout visibility, and history recovery passed.');

  // Exercise the named key and custom model through the real stock CLI, as
  // opposed to the built-in OpenAI provider used by the storage checks above.
  const customModel = 'gateway/gpt-5.6-luna';
  const customConfig = `model = "${customModel}"\nmodel_provider = "gateway"\n[model_providers.gateway]\nname = "Gateway"\nbase_url = "${providerUrl}"\nenv_key = "HIVE_TEST_CODEX_GATEWAY_KEY"\nwire_api = "responses"\n[features]\nmemories = false\nplugins = false\n`;
  await fs.writeFile(path.join(operator, 'config.toml'), customConfig);
  const projection = await planToolProviderProjection({ tool: 'codex', homeDir: root, env: { ...env, HIVE_TEST_CODEX_GATEWAY_KEY: 'synthetic-provider-key' } });
  assert.deepEqual(projection.envNames, ['HIVE_TEST_CODEX_GATEWAY_KEY']);
  await fs.writeFile(path.join(task, 'config.toml'), projection.copies[0].content);
  const custom = run(codex, ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', 'verify custom provider'], { ...options, env: { ...env, ...projection.env, CODEX_HOME: task } });
  custom.child.stdin.end();
  assert.match((await custom).stdout, /synthetic reply/u);
  assert.deepEqual(providerRequest, { model: customModel, authorization: 'Bearer synthetic-provider-key' });
  console.log('Stock Codex used the projected custom model and provider credential.');
} finally {
  provider.closeAllConnections();
  provider.close();
  await fs.rm(root, { force: true, recursive: true });
}
