/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureClaudeQuietConfig } from '../src/lib/agents/claude/quiet-config.mjs';
import { runConfigureClaude, verifyConfigureClaude } from '../src/lib/agents/claude/configure-claude.mjs';
import { ensureDisallowedToolsInSettings, buildFilteredMcpConfig } from '../src/lib/prompts/useless-tools.mjs';
import { buildMcpConfigWithoutPlaywright } from '../src/lib/playwright/mcp.mjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

for (const run of [ensureClaudeQuietConfig, ensureDisallowedToolsInSettings, runConfigureClaude]) {
  test(run.name + ' leaves broken operator data untouched', async t => {
    const settingsPath = path.join(await fixture(t), 'settings.json');
    for (const content of ['{"private-canary":', '[]', 'null', '{"env":[]}', '{"disallowedTools":"invalid"}']) {
      await fs.writeFile(settingsPath, content);
      await assert.rejects(run({ settingsPath, log: async () => {} }), error => !error.message.includes('private-canary'));
      assert.equal(await fs.readFile(settingsPath, 'utf8'), content);
    }
  });
  test(run.name + ' refuses redirected and unwritable destinations', async t => {
    const root = await fixture(t);
    const target = path.join(root, 'original');
    const settingsPath = path.join(root, 'settings.json');
    await fs.writeFile(target, '{}');
    await fs.symlink(target, settingsPath);
    const log = async () => {};
    await assert.rejects(run({ settingsPath, log }));
    assert.equal(await fs.readFile(target, 'utf8'), '{}');
    await assert.rejects(run({ settingsPath: path.join(target, 'child'), log }));
  });
}

test('concurrent settings writers retain both updates and unrelated fields', async t => {
  const settingsPath = path.join(await fixture(t), 'settings.json');
  await fs.writeFile(settingsPath, '{"env":{"KEEP":"yes"}}');
  await Promise.all([ensureClaudeQuietConfig({ settingsPath }), ensureDisallowedToolsInSettings({ settingsPath })]);
  assert.ok((await verifyConfigureClaude({ settingsPath })).ok);
  assert.equal(JSON.parse(await fs.readFile(settingsPath, 'utf8')).env.KEEP, 'yes');
  assert.equal((await fs.stat(settingsPath)).mode & 0o077, 0);
});

test('repository MCP never replaces an unreadable operator and concurrent sessions use private files', async t => {
  const dir = await fixture(t);
  const old = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => {
    if (old == null) delete process.env.HOME;
    else process.env.HOME = old;
  });
  const operator = path.join(dir, '.claude.json');
  await fs.writeFile(path.join(dir, '.mcp.json'), '{"mcpServers":{"example":{"command":"repository"}}}');
  await fs.writeFile(operator, '{"private-canary":');
  await assert.rejects(buildFilteredMcpConfig({ projectDir: dir }), error => !error.message.includes('private-canary'));
  await assert.rejects(buildMcpConfigWithoutPlaywright());
  await fs.writeFile(operator, '{"mcpServers":{"example":{"command":"operator"},"browser":{"command":"npx","args":["@playwright/mcp"]}}}');
  const paths = await Promise.all([buildFilteredMcpConfig({ projectDir: dir }), buildFilteredMcpConfig({ projectDir: dir }), buildMcpConfigWithoutPlaywright()]);
  t.after(() => Promise.all(paths.map(file => fs.rm(file, { force: true }))));
  assert.equal(new Set(paths).size, 3);
  assert.ok(JSON.parse(await fs.readFile(paths[0], 'utf8')).mcpServers.browser);
  assert.equal(JSON.parse(await fs.readFile(paths[2], 'utf8')).mcpServers.browser, undefined);
  for (const file of paths) {
    assert.equal((await fs.stat(file)).mode & 0o077, 0);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).mcpServers.example.command, 'operator');
  }
});

test('Playwright discovery never advertises failed npm output or leaks registration arguments', async () => {
  const { ensureConnectedPlaywrightMcpServer, getPlaywrightMcpListTimeoutSeconds, hasInstalledMcpPackage } = await import('../src/lib/playwright/mcp.mjs');
  const diagnostics = [];
  assert.equal(hasInstalledMcpPackage({ code: 1, stdout: '@playwright/mcp@0.1.2' }), false);
  assert.equal(hasInstalledMcpPackage({ code: 0, stdout: '@playwright/mcp@0.1.2' }), true);
  const result = await ensureConnectedPlaywrightMcpServer({ list: async () => ({ code: 0, stdout: 'playwright --arg=private-canary - Connected' }), log: async line => diagnostics.push(line) });
  assert.equal(result, true);
  assert.doesNotMatch(diagnostics.join(' '), /private-canary/);
  assert.equal(getPlaywrightMcpListTimeoutSeconds({ PLAYWRIGHT_MCP_PREFLIGHT_TIMEOUT_SECONDS: '90bad' }), 30);
});

test('an explicitly selected broken OpenCode MCP file cannot be treated as absent', async t => {
  const { getOpenCodePlaywrightMcpDisableEnv } = await import('../src/lib/playwright/mcp.mjs');
  const dir = await fixture(t);
  const env = { XDG_CONFIG_HOME: dir, OPENCODE_CONFIG: path.join(dir, 'missing') };
  await assert.rejects(getOpenCodePlaywrightMcpDisableEnv({ env, cwd: dir }));
  await fs.mkdir(env.OPENCODE_CONFIG);
  await assert.rejects(getOpenCodePlaywrightMcpDisableEnv({ env, cwd: dir }));
});

test('configure-claude never falls back to operator defaults for a missing path argument', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const dir = await fixture(t);
  const settings = path.join(dir, '.claude', 'settings.json');
  await fs.mkdir(path.dirname(settings));
  await fs.writeFile(settings, '{}');
  for (const args of [['--settings-path='], ['-s'], ['--settings-path', settings, '-s', settings]]) {
    await assert.rejects(promisify(execFile)(process.execPath, ['src/cli/configure-claude.mjs', ...args], { env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: path.dirname(settings) } }), error => error.code === 1 && /settings-path/.test(error.stderr));
    assert.equal(await fs.readFile(settings, 'utf8'), '{}');
  }
});

test('failed Codex registration listing checks the selected home and keeps diagnostics private', async t => {
  const { getCodexPlaywrightMcpDisableConfigArgs } = await import('../src/lib/playwright/mcp.mjs');
  const dir = await fixture(t);
  const diagnostics = [];
  const binary = path.join(dir, 'fake codex');
  await fs.writeFile(binary, '#!/bin/sh\necho "private-canary" >&2\nexit 1\n', { mode: 0o700 });
  const options = { env: { ...process.env, CODEX_HOME: dir }, codexPath: binary, log: async line => diagnostics.push(line) };
  const file = path.join(dir, 'config.toml');
  await fs.writeFile(file, '[mcp_servers.browser]\ncommand="npx"\nargs=["@playwright/mcp"]\n');
  assert.deepEqual(await getCodexPlaywrightMcpDisableConfigArgs(options), ['-c', 'mcp_servers.browser.enabled=false']);
  assert.match(diagnostics.join(' '), /config.toml/);
  await fs.writeFile(file, '[private-canary');
  await assert.rejects(getCodexPlaywrightMcpDisableConfigArgs(options), error => !error.message.includes('private-canary'));
  await fs.writeFile(binary, '#!/bin/sh\necho "browser npx @playwright/mcp enabled"\necho "playwright_private-canary error" >&2\n');
  assert.deepEqual(await getCodexPlaywrightMcpDisableConfigArgs(options), ['-c', 'mcp_servers.browser.enabled=false']);
  assert.doesNotMatch(diagnostics.join(' '), /private-canary/);
});
