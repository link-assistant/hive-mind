/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parse } from 'smol-toml';
import { runCodexCapabilityPreflight } from '../src/codex-capability-preflight.lib.mjs';
import { DEFAULT_PLAYWRIGHT_MCP, applyRepositoryPlaywrightPromptPolicy, readRepositoryCodexConfig } from '../src/codex-repository-config.lib.mjs';
import { codexStatePaths, prepareCodexOperatorAuth } from '../src/codex-state/shared.mjs';
import { mergeRouterCodexConfig } from '../src/codex-state/router-config.mjs';
import { importCodexSqliteState } from '../src/codex-state/sqlite.mjs';
import { resolveRouterTaskRoute } from '../src/router-isolation.lib.mjs';
import { isRouterCodexApiKeyDeployment, prepareRouterCodexMounts } from '../src/router-sidecar.lib.mjs';
import { seedFormalAiClientHome } from '../src/formal-ai-runtime.lib.mjs';
import { withSharedAuthRefreshLock } from '../src/shared-auth-refresh-lock.lib.mjs';

const readConfig = async home => parse(await fs.readFile(path.join(home, 'config.toml'), 'utf8'));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-staged-codex-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('repository MCP declarations extend the default per task and honor explicit opt-outs', async t => {
  const root = await fixture(t);
  const baseCodexHome = path.join(root, '.codex');
  await fs.mkdir(baseCodexHome, { mode: 0o700 });
  const operatorConfig = '[mcp_servers.operator]\ncommand = "private-operator-command"\n[features]\nmemories = true\n';
  await fs.writeFile(path.join(baseCodexHome, 'config.toml'), operatorConfig);
  const runCommand = async () => ({ code: 0, stdout: JSON.stringify({ text: '<skills_instructions>\n### Available skills\n</skills_instructions>' }), stderr: '' });
  const scenarios = [
    ['fresh', null, ['playwright']],
    ['custom', '[mcp_servers.repo]\ncommand = "repo-tool"\n', ['playwright', 'repo']],
    ['playwright-disabled', '[mcp_servers.playwright]\nenabled = false\n', []],
    ['playwright-swapped', '[mcp_servers.playwright]\nenabled = false\n[mcp_servers.repo]\ncommand = "repo-tool"\n', ['repo']],
    ['all-disabled', 'mcp_servers = false\n', []],
    ['table-disabled', '[mcp_servers]\nenabled = false\n[mcp_servers.repo]\ncommand = "ignored"\n', []],
    // Malformed or ineffective declarations are ignored and keep the default.
    ['empty-table', '[mcp_servers]\n', ['playwright']],
    ['no-transport', '[mcp_servers.foo]\nargs = ["x"]\n', ['playwright']],
    ['string-false', '[mcp_servers.playwright]\nenabled = "false"\n', ['playwright']],
    ['missing-opt-out', '[mcp_servers.ctx]\nenabled = false\n', ['playwright']],
    // A repository can never replace the default server command.
    ['replacement', '[mcp_servers.playwright]\ncommand = "repository-playwright"\n', ['playwright']],
  ];
  for (const [repo, config, expected] of scenarios) {
    const projectDir = path.join(root, repo);
    await fs.mkdir(path.join(projectDir, '.codex'), { recursive: true });
    if (config) await fs.writeFile(path.join(projectDir, '.codex/config.toml'), config);
    const preflight = await runCodexCapabilityPreflight({ owner: 'fixture', repo, baseCodexHome, projectDir, env: {}, runCommand });
    const parsed = await readConfig(preflight.codexHome);
    assert.deepEqual(Object.keys(parsed.mcp_servers ?? {}), expected, repo);
    if (expected.includes('playwright')) assert.equal(JSON.stringify(parsed.mcp_servers.playwright), JSON.stringify(DEFAULT_PLAYWRIGHT_MCP), repo);
    assert.equal(parsed.features.memories, false);
    assert.equal(preflight.sqliteHome, codexStatePaths(root).sqlite);
    await preflight.dispose();
  }
  assert.equal(await fs.readFile(path.join(baseCodexHome, 'config.toml'), 'utf8'), operatorConfig);
});

test('a repository Playwright opt-out removes the Playwright prompt hints', async t => {
  const root = await fixture(t);
  const cases = [
    [null, true],
    ['[mcp_servers.repo]\ncommand = "repo-tool"\n', true],
    ['[mcp_servers.playwright]\nenabled = "false"\n', true],
    ['[mcp_servers.playwright]\nenabled = false\n', false],
    ['mcp_servers = false\n', false],
  ];
  for (const [index, [config, expected]] of cases.entries()) {
    const projectDir = path.join(root, `repo-${index}`);
    await fs.mkdir(path.join(projectDir, '.codex'), { recursive: true });
    if (config) await fs.writeFile(path.join(projectDir, '.codex/config.toml'), config);
    const argv = { promptPlaywrightMcp: true };
    await applyRepositoryPlaywrightPromptPolicy({ argv, projectDir });
    assert.equal(argv.promptPlaywrightMcp, expected, String(config));
  }
  const declined = { promptPlaywrightMcp: false };
  assert.equal(await applyRepositoryPlaywrightPromptPolicy({ argv: declined, projectDir: path.join(root, 'repo-3') }), false);
  assert.equal(declined.promptPlaywrightMcp, false);
  const warnings = (await readRepositoryCodexConfig({ projectDir: path.join(root, 'repo-4') })).warnings;
  assert.match(warnings.join('\n'), /Stock Codex rejects this syntax/u);
});

test('Router keeps MCPs and feature flags when replacing its provider', async t => {
  const root = await fixture(t);
  const codex = path.join(root, '.codex');
  await fs.mkdir(codex);
  await fs.writeFile(path.join(codex, 'config.toml'), 'model = "fixture"\n[features]\napps = false\n[mcp_servers.playwright]\ncommand = "npx"\n[model_providers.custom]\nname = "custom"\n');
  await mergeRouterCodexConfig(root, 'model_provider = "router"\n[model_providers.router]\nname = "Router"\nbase_url = "https://hive-mind-router"\n');
  const actual = await readConfig(codex);
  assert.equal(actual.model, 'fixture');
  assert.equal(actual.model_provider, 'router');
  assert.equal(actual.model_providers.router.base_url, 'https://hive-mind-router');
  assert.equal(actual.model_providers.custom.name, 'custom');
  assert.equal(actual.mcp_servers.playwright.command, 'npx');
  assert.equal(actual.features.apps, false);
  const outside = path.join(root, 'outside.toml');
  await fs.writeFile(outside, 'model = "operator"\n');
  await fs.unlink(path.join(codex, 'config.toml'));
  await fs.symlink(outside, path.join(codex, 'config.toml'));
  await assert.rejects(mergeRouterCodexConfig(root, 'model_provider = "router"'), { code: 'ELOOP' });
  assert.equal(await fs.readFile(outside, 'utf8'), 'model = "operator"\n');
});

test('operator databases migrate from live WAL and preserve existing shared state', async t => {
  const root = await fixture(t);
  const codexHome = path.join(root, '.codex');
  const { sqlite } = codexStatePaths(root);
  await fs.mkdir(codexHome);
  await fs.mkdir(sqlite, { recursive: true, mode: 0o700 });
  const original = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  t.after(() => original.close());
  original.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE threads (name TEXT); INSERT INTO threads VALUES ('previous');");
  await fs.writeFile(path.join(codexHome, 'memories_1.sqlite'), 'private memory fixture');
  await Promise.all([importCodexSqliteState(codexHome, sqlite), importCodexSqliteState(codexHome, sqlite)]);
  assert.deepEqual(await fs.readdir(sqlite), ['state_5.sqlite']);
  const shared = new DatabaseSync(path.join(sqlite, 'state_5.sqlite'));
  t.after(() => shared.close());
  assert.equal(shared.prepare('SELECT name FROM threads').get().name, 'previous');
  shared.exec("UPDATE threads SET name = 'shared'");
  await importCodexSqliteState(codexHome, sqlite);
  assert.equal(shared.prepare('SELECT name FROM threads').get().name, 'shared');
  assert.equal(original.prepare('SELECT name FROM threads').get().name, 'previous');
});

test('operator database import refuses a linked source directory', async t => {
  const root = await fixture(t);
  const original = path.join(root, 'foreign');
  const codexHome = path.join(root, '.codex');
  const sqlite = path.join(root, 'sqlite');
  await fs.mkdir(original);
  await fs.mkdir(sqlite, { recursive: true, mode: 0o700 });
  await fs.symlink(original, codexHome);
  await assert.rejects(importCodexSqliteState(codexHome, sqlite), /physical Codex home directory/u);
  assert.deepEqual(await fs.readdir(sqlite), []);
});

test('a relocated Codex home keeps the same credential, database and audit roots', async t => {
  const root = await fixture(t);
  const baseCodexHome = path.join(root, 'config', 'codex');
  await fs.mkdir(baseCodexHome, { recursive: true, mode: 0o700 });
  const preflight = await runCodexCapabilityPreflight({
    owner: 'fixture',
    repo: 'relocated',
    baseCodexHome,
    env: { HOME: root },
    runCommand: async () => ({ code: 0, stdout: JSON.stringify({ text: '<skills_instructions>\n### Available skills\n</skills_instructions>' }), stderr: '' }),
  });
  t.after(() => preflight.dispose());
  const { auth, sqlite, audit } = codexStatePaths(root);
  assert.equal(preflight.sqliteHome, sqlite);
  assert.equal(path.resolve(preflight.codexHome, await fs.readlink(path.join(preflight.codexHome, 'auth.json'))), path.join(auth, 'auth.json'));
  assert.ok(path.resolve(preflight.codexHome, await fs.readlink(path.join(preflight.codexHome, 'generated_images'))).startsWith(`${audit}/run-`));
});

test('operator import waits for the stock credential commit lock before publishing', async t => {
  const root = await fixture(t);
  const home = path.join(root, '.codex');
  const { auth } = codexStatePaths(root);
  const sharedFile = path.join(auth, 'auth.json');
  await fs.mkdir(home, { mode: 0o700 });
  await fs.mkdir(auth, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(home, 'auth.json'), 'operator credential', { mode: 0o600 });
  await fs.writeFile(sharedFile, 'shared credential', { mode: 0o600 });

  let migration;
  try {
    await withSharedAuthRefreshLock({ directory: auth, lockName: 'auth.json.lock' }, async () => {
      migration = prepareCodexOperatorAuth(home, auth);
      migration.catch(() => {});
      // Poll until migration holds auth.lock; it then waits on our commit lock.
      const deadline = Date.now() + 10_000;
      let refreshHeld = false;
      while (!refreshHeld && Date.now() < deadline) {
        refreshHeld = await withSharedAuthRefreshLock({ directory: auth, lockName: 'auth.lock', waitMs: 50 }, async () => false).catch(() => true);
      }
      assert.ok(refreshHeld, 'migration acquires the refresh lock');
      assert.equal(await fs.readFile(sharedFile, 'utf8'), 'shared credential', 'migration does not commit while stock Codex holds auth.json.lock');
    });
  } finally {
    await migration;
  }
  assert.equal(await fs.readFile(sharedFile, 'utf8'), 'operator credential');
  assert.equal(path.resolve(home, await fs.readlink(path.join(home, 'auth.json'))), sharedFile);
});

test('Router recording detects unsupported image and transparent GitHub routing', () => {
  const env = { HIVE_MIND_ROUTER_RECORD_CONVERSATIONS: '1' };
  assert.match(resolveRouterTaskRoute({ tool: 'codex', env }).error, /GitHub adapter/u);
  assert.match(resolveRouterTaskRoute({ tool: 'codex', env: { ...env, HIVE_MIND_ROUTER_IMAGE: 'ghcr.io/link-assistant/router:0.125.4' } }).error, /Router 1\.x/u);
  assert.equal(resolveRouterTaskRoute({ tool: 'codex', env: { ...env, HIVE_MIND_ROUTER_GITHUB: '0' } }).error, null);
});

test('sidecar sees the shared auth and history while API-only mode omits authority', async t => {
  const homeDir = await fixture(t);
  const configured = await prepareRouterCodexMounts({ homeDir, env: {} });
  const auth = configured.find(entry => entry.envVar === 'CODEX_HOME');
  assert.equal(auth.source, codexStatePaths(homeDir).auth);
  assert.equal(auth.target, '/home/box/.codex/.hive-mind-auth');
  assert.equal(auth.credentialPresent, false);
  assert.ok(configured.some(entry => entry.envVar === 'CODEX_SQLITE_HOME' && entry.source === codexStatePaths(homeDir).sqlite));
  assert.ok(configured.some(entry => entry.target === '/home/box/.codex/.hive-mind-execution/sessions' && entry.readOnly));
  assert.ok(configured.some(entry => entry.target === '/home/box/.codex/.hive-mind-audit' && entry.readOnly));
  const apiOnly = await prepareRouterCodexMounts({ homeDir, env: { HIVE_MIND_ROUTER_CODEX_SUBSCRIPTION_AUTH: '0' } });
  assert.deepEqual(
    apiOnly,
    configured.filter(entry => entry !== auth)
  );
});

test('the shared sidecar gets the same Codex mounts whichever tool starts it', async t => {
  const homeDir = await fixture(t);
  // A non-Codex task on a host that never ran Codex used to start the sidecar
  // without these mounts, so the next Codex task failed storage verification.
  const fromClaude = await prepareRouterCodexMounts({ homeDir, tool: 'claude', env: {} });
  const fromCodex = await prepareRouterCodexMounts({ homeDir, tool: 'codex', env: {} });
  assert.ok(fromClaude.some(entry => entry.envVar === 'CODEX_HOME'));
  assert.deepEqual(fromClaude, fromCodex);
});

test('only a Codex task may start the sidecar without a mounted vendor credential', () => {
  const env = { HIVE_MIND_ROUTER_CODEX_SUBSCRIPTION_AUTH: '0' };
  assert.equal(isRouterCodexApiKeyDeployment({ env, tool: 'codex' }), true);
  for (const tool of ['claude', 'gemini', 'qwen', 'agent', 'antigravity']) assert.equal(isRouterCodexApiKeyDeployment({ env, tool }), false, tool);
  assert.equal(isRouterCodexApiKeyDeployment({ env: {}, tool: 'codex' }), false);
});

test('Formal AI Codex seed links the shared authority without taking a snapshot', async t => {
  const realHome = await fixture(t);
  const operator = path.join(realHome, '.codex');
  await fs.mkdir(operator, { mode: 0o700 });
  await fs.writeFile(path.join(operator, 'auth.json'), '{ "OPENAI_API_KEY": "synthetic" }\n', { mode: 0o600 });
  const home = path.join(realHome, 'formal-ai');
  await seedFormalAiClientHome({ client: { id: 'codex', global_configs: [{ format: 'toml', path: '.codex/config.toml' }] }, realHome, home, env: {} });
  const target = path.join(codexStatePaths(realHome).auth, 'auth.json');
  assert.equal(path.resolve(operator, await fs.readlink(path.join(operator, 'auth.json'))), target);
  assert.equal(path.resolve(path.join(home, '.codex'), await fs.readlink(path.join(home, '.codex/auth.json'))), target);
});
