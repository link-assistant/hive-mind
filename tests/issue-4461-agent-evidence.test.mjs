/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { prepareAgentsMdAsClaudeMd, cleanupAgentsMdAsClaudeMd } from '../src/lib/agents/agents-md-claude-support.mjs';
import { ensureGeminiFamilySettings } from '../src/lib/agents/gemini/family-settings.mjs';
import { buildPluginCachePath, buildPluginPayloadRepairs, CLAUDE_PLUGIN_CLI, inspectPluginPayloads } from '../src/lib/agents/plugin-cache.mjs';
import { assertApprovedPlaywrightRegistration } from '../src/lib/agents/mcp-baseline.mjs';
import { parseAgentTokenUsage } from '../src/lib/agents/token-usage.mjs';
import { parseStatuspageSummary, fetchProviderIncidents } from '../src/lib/agents/tools/provider-status.mjs';
import { validateToolConnection } from '../src/lib/agents/tools/runtime/connection-validation.mjs';
import { getLiveInputCapability } from '../src/lib/agents/tools/runtime/live-input-capabilities.mjs';

async function workspace(t) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-evidence-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
  return tempDir;
}
test('a failed Git probe never authorizes CLAUDE.md removal', async t => {
  const tempDir = await workspace(t);
  await fs.writeFile(path.join(tempDir, 'AGENTS.md'), 'original');
  const params = { tempDir, path, fs, argv: { autoSupportAgentsMdAsClaudeMd: true } };
  const state = await prepareAgentsMdAsClaudeMd(params);
  for (const responses of [[128], [0, 128], [0, null]]) {
    const $ = () => async () => ({ code: responses.shift(), stdout: '' });
    const result = await cleanupAgentsMdAsClaudeMd({ ...params, state, $ });
    assert.equal(result.action, 'status-unverified');
    assert.equal(await fs.readFile(state.claudePath, 'utf8'), 'original');
  }
});
test('temporary instruction creation cannot follow a dangling link', async t => {
  const tempDir = await workspace(t);
  await fs.writeFile(path.join(tempDir, 'AGENTS.md'), 'original');
  await fs.symlink('unrelated', path.join(tempDir, 'CLAUDE.md'));
  await assert.rejects(prepareAgentsMdAsClaudeMd({ tempDir, path, fs, argv: { autoSupportAgentsMdAsClaudeMd: true } }), { code: 'EEXIST' });
  await assert.rejects(fs.stat(path.join(tempDir, 'unrelated')), { code: 'ENOENT' });
});
test('a denied settings read preserves existing configuration', async t => {
  for (const tool of ['gemini', 'qwen']) {
    const settingsPath = path.join(await workspace(t), 'settings.json');
    await fs.writeFile(settingsPath, '{"private":true}');
    const result = await ensureGeminiFamilySettings({
      tool,
      settings: { new: true },
      settingsPath,
      fsImpl: {
        ...fs,
        readFile: async () => {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        },
      },
    });
    assert.equal(result.applied, false);
    assert.equal(await fs.readFile(settingsPath, 'utf8'), '{"private":true}');
  }
});
test('plugin repair preserves payload after uninstall refusal', async t => {
  const agentHome = await workspace(t);
  const pluginId = 'demo@fixture';
  const root = buildPluginCachePath({ agentHome, pluginId });
  await fs.mkdir(root, { recursive: true });
  const strategy = buildPluginPayloadRepairs({ cli: CLAUDE_PLUGIN_CLI })[1];
  await assert.rejects(strategy.apply({ command: 'claude', pluginId, agentHome, runCommand: async () => ({ code: 1 }) }));
  await fs.access(root);
});
test('plugin caches require scoped paths and readable directories', async t => {
  const agentHome = await workspace(t);
  for (const pluginId of ['..@market', 'a@..', '../outside@market', '']) assert.throws(() => buildPluginCachePath({ agentHome, pluginId }));
  await fs.writeFile(path.join(agentHome, 'plugins'), 'not a directory');
  await assert.rejects(inspectPluginPayloads({ agentHome, plugins: ['demo@fixture'] }), { code: 'ENOTDIR' });
});
test('unapproved MCP registration refuses repair and hides arguments', () => {
  for (const tool of ['claude', 'codex', 'agent', 'opencode', 'gemini', 'qwen', 'antigravity']) {
    const server = { command: 'npx', args: ['@playwright/mcp'] };
    assert.doesNotThrow(() => assertApprovedPlaywrightRegistration(server, tool));
    assert.throws(
      () => assertApprovedPlaywrightRegistration({ ...server, env: { key: 'canary' } }, tool),
      error => !error.message.includes('canary')
    );
  }
});
test('invalid usage and negative charges cannot become observed zeros or reduce a bill', () => {
  const step = (input, cost) => JSON.stringify({ type: 'step_finish', part: { tokens: { input }, cost } });
  const usage = parseAgentTokenUsage(step(null, -1) + '\n' + step(-5, 2));
  assert.equal(usage.tokenFieldAvailability.inputTokens, false);
  assert.equal(usage.inputTokens, 0);
  assert.equal(usage.providerTotalCostUSD, null);
  assert.equal(usage.totalCost, 2);
});
test('incomplete status pages and incident history are unavailable', async () => {
  for (const body of [{}, { status: { indicator: 'none' }, incidents: {} }]) {
    assert.equal(parseStatuspageSummary(body, { tool: 'codex' }).ok, false);
    const result = await fetchProviderIncidents('codex', { enabled: true, fetchImpl: async () => globalThis.Response.json(body) });
    assert.equal(result.ok, false);
  }
});
test('unknown tools cannot validate through Claude or inherit a live input transport', async () => {
  let probes = 0;
  const tool = 'constructor';
  assert.equal(getLiveInputCapability(tool).supported, false);
  assert.equal(
    await validateToolConnection({
      tool,
      validateClaudeConnection: () => {
        probes++;
        return true;
      },
    }),
    false
  );
  assert.equal(probes, 0);
});

test('repair cannot remove its source or write through a redirected plugin cache', async t => {
  const agentHome = await workspace(t);
  const pluginId = 'demo@fixture';
  const root = buildPluginCachePath({ agentHome, pluginId });
  await fs.mkdir(path.join(root, 'version'), { recursive: true });
  const copy = buildPluginPayloadRepairs({ cli: CLAUDE_PLUGIN_CLI })[2];
  await assert.rejects(copy.apply({ pluginId, agentHome, copyFrom: agentHome }));
  await fs.access(path.join(root, 'version'));
  const redirected = await workspace(t);
  await fs.symlink(path.join(agentHome, 'plugins'), path.join(redirected, 'plugins'));
  await assert.rejects(copy.apply({ pluginId, agentHome: redirected, copyFrom: agentHome }));
  await fs.access(path.join(root, 'version'));
});

test('memory policy preserves malformed Gemini settings and refuses conflicting backups', async t => {
  const { ensureGeminiFamilyMemoryDisabled } = await import('../src/lib/agents/memory-policy.mjs');
  const settingsPath = path.join(await workspace(t), 'settings.json');
  const apply = () => ensureGeminiFamilyMemoryDisabled({ tool: 'gemini', settingsPath });
  await fs.writeFile(settingsPath, '{first');
  assert.equal((await apply()).applied, true);
  await fs.writeFile(settingsPath, '{second');
  assert.equal((await apply()).applied, false);
  assert.equal(await fs.readFile(settingsPath + '.invalid', 'utf8'), '{first');
  assert.equal(await fs.readFile(settingsPath, 'utf8'), '{second');
});

test('conflicting Agent terminal evidence does not clear prior failures', async () => {
  const { isAgentStrongCompletionEvent, buildAgentArgs } = await import('../src/lib/agents/command.mjs');
  assert.throws(() => buildAgentArgs(), /model is required/);
  for (const fields of [{ is_error: true }, { status: 'failed' }, { error: 'denied' }, { success: false }]) assert.equal(isAgentStrongCompletionEvent({ type: 'result', subtype: 'success', ...fields }), false);
  assert.equal(isAgentStrongCompletionEvent({ type: 'result', subtype: 'success' }), true);
  const { mergeAgentModelOverlayConfigContent } = await import('../src/lib/agents/model-overlay.mjs');
  assert.equal(mergeAgentModelOverlayConfigContent('{', 'kilo/nemotron-3.5-lightning-free'), null);
});
