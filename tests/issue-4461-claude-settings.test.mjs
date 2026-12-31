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

test('Claude plugin declarations cannot escape through linked manifests or directories, silently unpin or echo clone output', async t => {
  const { materializeRepositoryClaudePlugins } = await import('../src/lib/agents/claude/repository-config.mjs');
  const projectDir = await fixture(t);
  const workDir = await fixture(t);
  const market = path.join(projectDir, 'market');
  const manifest = path.join(market, '.claude-plugin', 'marketplace.json');
  await fs.mkdir(path.dirname(manifest), { recursive: true });
  await fs.symlink(workDir, path.join(market, 'outside'));
  const declarations = { warnings: [], marketplaces: { local: { source: 'directory', path: 'market' } }, plugins: [{ id: 'p@local', name: 'p', marketplace: 'local' }] };
  const content = source => JSON.stringify({ plugins: [{ name: 'p', source }] });
  const clone = async () => {
    throw new Error('private-canary');
  };
  const run = () => materializeRepositoryClaudePlugins({ projectDir, workDir, declarations, clone });
  for (const source of ['./outside', { source: 'github', repo: 'owner/p', sha: 'bad' }, { source: 'github', repo: 'owner/p' }]) {
    await fs.writeFile(manifest, content(source));
    const result = await run();
    assert.deepEqual(result.loaded, []);
    assert.equal(result.warnings.length, 1);
    assert.doesNotMatch(result.warnings[0], /private-canary/);
    if (source.sha) assert.match(result.warnings[0], /pin|sha/i);
  }
  const other = path.join(workDir, 'external.json');
  await fs.writeFile(other, content('./'));
  await fs.unlink(manifest);
  await fs.symlink(other, manifest);
  assert.deepEqual((await run()).loaded, []);
});

test('changing checkout plugin declarations between tasks invalidates a previous empty result', async t => {
  const { resolveRepositoryClaudePluginArgs } = await import('../src/lib/agents/claude/repository-config.mjs');
  const projectDir = await fixture(t);
  const first = await resolveRepositoryClaudePluginArgs({ projectDir });
  assert.deepEqual(first.args, []);
  await first.cleanup();
  await fs.mkdir(path.join(projectDir, '.claude'));
  await fs.writeFile(path.join(projectDir, '.claude', 'settings.json'), '{"enabledPlugins":{"p@local":true},"extraKnownMarketplaces":{"local":{"source":{"source":"directory","path":"."}}}}');
  await fs.mkdir(path.join(projectDir, '.claude-plugin'));
  await fs.writeFile(path.join(projectDir, '.claude-plugin', 'marketplace.json'), '{"plugins":[{"name":"p","source":"./"}]}');
  const next = await resolveRepositoryClaudePluginArgs({ projectDir });
  t.after(next.cleanup);
  assert.deepEqual(next.loaded, ['p@local']);
});

test('Claude session cleanup spans retries, keeps prepared files and never reuses files between runs', async t => {
  const { createClaudeSessionFiles } = await import('../src/lib/agents/claude/repository-config.mjs');
  const projectDir = await fixture(t);
  const options = { projectDir, log: async () => {} };
  const session = createClaudeSessionFiles(options);
  const first = session.plugins();
  assert.equal(first, session.plugins());
  const other = createClaudeSessionFiles(options);
  assert.notEqual(first, other.plugins());
  for (const file of ['first', 'retry', 'prepared']) {
    const dest = path.join(projectDir, file);
    await fs.writeFile(dest, '{}');
    (file === 'prepared' ? other : session).track(dest);
  }
  await other.retain();
  await session.cleanup();
  await other.cleanup();
  assert.deepEqual(await fs.readdir(projectDir), ['prepared']);
});

test('agent-commander guidance requires an executable file on an absolute PATH', async t => {
  const { checkAgentCommanderGuidance } = await import('../src/lib/agents/native/native-agent-command.mjs');
  const dir = await fixture(t);
  const command = path.join(dir, 'start-agent');
  const warnings = [];
  const argv = { promptSubagentsViaAgentCommander: true };
  const probe = async () => checkAgentCommanderGuidance({ argv, log: async message => warnings.push(message) }, dir);
  await probe();
  assert.equal(argv.agentCommanderInstalled, false);
  await fs.writeFile(command, '', { mode: 0o600 });
  await probe();
  assert.equal(argv.agentCommanderInstalled, false);
  assert.match(warnings[1], /not executable/);
  await fs.chmod(command, 0o700);
  await probe();
  assert.equal(argv.agentCommanderInstalled, true);
  assert.equal(warnings.length, 2);
});

test('a rejected setup log cannot strand a private session config', async t => {
  const { resolveClaudeSessionToolFlags } = await import('../src/lib/prompts/useless-tools.mjs');
  const projectDir = await fixture(t);
  const env = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  t.after(() => {
    for (const [key, value] of Object.entries(env))
      if (value == null) delete process.env[key];
      else process.env[key] = value;
  });
  process.env.HOME = projectDir;
  process.env.TMPDIR = projectDir;
  await fs.writeFile(path.join(projectDir, '.claude.json'), '{}');
  await assert.rejects(
    resolveClaudeSessionToolFlags({
      argv: {},
      projectDir,
      log: async line => {
        if (line.includes('disabled for this session')) throw new Error('logging stopped');
      },
    }),
    /logging stopped/
  );
  assert.deepEqual(await fs.readdir(projectDir), ['.claude.json']);
});
