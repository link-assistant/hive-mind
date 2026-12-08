/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'smol-toml';
import { runCodexCapabilityPreflight } from '../src/codex-capability-preflight.lib.mjs';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { mergeRouterCodexConfig } from '../src/codex-state/router-config.mjs';
import { prepareRouterCodexMounts } from '../src/router-sidecar.lib.mjs';
import { seedFormalAiClientHome } from '../src/formal-ai-runtime.lib.mjs';

const readConfig = async home => parse(await fs.readFile(path.join(home, 'config.toml'), 'utf8'));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-staged-codex-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('repository MCP declarations replace the default per task and honor explicit opt-outs', async t => {
  const root = await fixture(t);
  const baseCodexHome = path.join(root, '.codex');
  await fs.mkdir(baseCodexHome, { mode: 0o700 });
  const operatorConfig = '[mcp_servers.operator]\ncommand = "private-operator-command"\n[features]\nmemories = true\n';
  await fs.writeFile(path.join(baseCodexHome, 'config.toml'), operatorConfig);
  const runCommand = async () => ({ code: 0, stdout: JSON.stringify({ text: '<skills_instructions>\n### Available skills\n</skills_instructions>' }), stderr: '' });
  const scenarios = [
    ['fresh', null, ['playwright']],
    ['custom', '[mcp_servers.repo]\ncommand = "repo-tool"\n', ['repo']],
    ['playwright-disabled', '[mcp_servers.playwright]\nenabled = false\n', []],
    ['all-disabled', 'mcp_servers = false\n', []],
    ['table-disabled', '[mcp_servers]\nenabled = false\n[mcp_servers.repo]\ncommand = "ignored"\n', []],
  ];
  for (const [repo, config, expected] of scenarios) {
    const projectDir = path.join(root, repo);
    await fs.mkdir(path.join(projectDir, '.codex'), { recursive: true });
    if (config) await fs.writeFile(path.join(projectDir, '.codex/config.toml'), config);
    const preflight = await runCodexCapabilityPreflight({ owner: 'fixture', repo, baseCodexHome, projectDir, env: {}, runCommand });
    const parsed = await readConfig(preflight.codexHome);
    assert.deepEqual(Object.keys(parsed.mcp_servers ?? {}), expected);
    assert.equal(parsed.features.memories, false);
    assert.equal(preflight.sqliteHome, codexStatePaths(root).sqlite);
    await preflight.dispose();
  }
  assert.equal(await fs.readFile(path.join(baseCodexHome, 'config.toml'), 'utf8'), operatorConfig);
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
});

test('sidecar sees the shared auth and history while API-only mode omits authority', async t => {
  const homeDir = await fixture(t);
  const configured = await prepareRouterCodexMounts({ homeDir, tool: 'codex', env: {} });
  const auth = configured.find(entry => entry.envVar === 'CODEX_HOME');
  assert.equal(auth.source, codexStatePaths(homeDir).auth);
  assert.equal(auth.target, '/home/box/.hive-mind/codex-auth');
  assert.equal(auth.credentialPresent, false);
  assert.ok(configured.some(entry => entry.envVar === 'CODEX_SQLITE_HOME' && entry.source === codexStatePaths(homeDir).sqlite));
  assert.ok(configured.some(entry => entry.target === '/home/box/.hive-mind/codex-execution/sessions' && entry.readOnly));
  assert.ok(configured.some(entry => entry.target === '/home/box/.hive-mind/codex-audit' && entry.readOnly));
  const apiOnly = await prepareRouterCodexMounts({ homeDir, tool: 'codex', env: { HIVE_MIND_ROUTER_CODEX_SUBSCRIPTION_AUTH: '0' } });
  assert.deepEqual(
    apiOnly,
    configured.filter(entry => entry !== auth)
  );
});

test('Formal AI Codex seed links the shared authority without taking a snapshot', async t => {
  const realHome = await fixture(t);
  const operator = path.join(realHome, '.codex');
  await fs.mkdir(operator, { mode: 0o700 });
  await fs.writeFile(path.join(operator, 'auth.json'), '{ "OPENAI_API_KEY": "synthetic" }\n', { mode: 0o600 });
  const home = path.join(realHome, 'formal-ai');
  await seedFormalAiClientHome({ client: { id: 'codex', global_configs: [{ format: 'toml', path: '.codex/config.toml' }] }, realHome, home, env: {} });
  const target = path.join(codexStatePaths(realHome).auth, 'auth.json');
  assert.equal(await fs.readlink(path.join(operator, 'auth.json')), target);
  assert.equal(await fs.readlink(path.join(home, '.codex/auth.json')), target);
});
