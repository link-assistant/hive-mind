// @hive-mind-test-suite default
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeWithAgentCommander } from '../src/lib/agents/tools/agent-commander.mjs';
import { resolveRuntimeCodexReasoningEffort } from '../src/lib/agents/codex/runtime/reasoning.mjs';
import { codexCliVersion, nativeCodexFlags, supportsCodexFlags, reasoningFlags, tierFlags } from '../src/lib/agents/codex/cli-flags.mjs';
test('use supported reasoning and tier flags on Codex 0.180 and retain legacy config for older binaries', () => {
  const native = supportsCodexFlags('codex-cli 0.180.0');
  assert.deepEqual(reasoningFlags(native, 'high'), ['--effort', 'high', '--reasoning-summary', 'auto']);
  assert.deepEqual(tierFlags(native, ['-c', 'service_tier=default'], true), []);
  assert.deepEqual(tierFlags(false, ['-c', 'service_tier=default'], true), ['-c', 'service_tier=default']);
  assert.deepEqual(tierFlags(native, ['-c', 'service_tier=default']), ['--service-tier', 'default']);
  for (const legacy of ['codex-cli 0.155.0', 'unrecognized']) assert.deepEqual(reasoningFlags(supportsCodexFlags(legacy), 'high', false), ['-c', 'model_reasoning_effort=high']);
});

test('wrapper text cannot imply native flag support and probe diagnostics exclude paths and output', async () => {
  for (const text of ['codex-cli 0.180.invalid', 'codex-cli 0.180.0\nwrapper', 'codex-cli 0.180.0extra']) assert.equal(supportsCodexFlags(text), false);
  assert.equal(supportsCodexFlags('codex-cli 0.181.0-alpha.2'), true);
  assert.equal(codexCliVersion('codex-cli 0.180.0+private'), 'codex-cli 0.180.0');
  assert.equal(codexCliVersion('codex-cli 0.180.0\nwrapper'), null);
  const warnings = [];
  assert.equal(await nativeCodexFlags('/missing/synthetic-private', {}, message => warnings.push(message)), false);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /synthetic-private/);
});

test('agent commander probes the same Codex binary it launches with CODEX_PATH and explicit overrides', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex flags '));
  const saved = { PATH: process.env.PATH, CODEX_PATH: process.env.CODEX_PATH };
  t.after(async () => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  const legacy = join(root, 'codex');
  const native = join(root, 'codex native');
  for (const [file, version] of [
    [legacy, '0.170.0'],
    [native, '0.180.0'],
  ])
    await writeFile(file, '#!/bin/sh\necho codex-cli ' + version + '\n', { mode: 0o700 });
  process.env.PATH = root;
  process.env.CODEX_PATH = native;
  for (const codexPath of [undefined, legacy]) {
    let selected;
    await executeWithAgentCommander({
      argv: { tool: 'codex', model: 'gpt-5.5', think: 'high', dryRun: true, codexPath, _codexProvider: { models: [] } },
      agentCommanderModule: {
        isToolSupported: () => true,
        agent: options => {
          selected = options.toolOptions;
          return { start: async () => {} };
        },
      },
      promptModule: { buildUserPrompt: () => 'task', buildSystemPrompt: () => 'system' },
      log: async () => {},
      tempDir: root,
    });
    assert.equal(selected.executable, codexPath ?? native);
    assert.equal(selected.extraArgs.includes('--reasoning-summary'), !codexPath);
  }
});

test('Codex metadata failure retains local defaults and excludes private diagnostics', async () => {
  const messages = [];
  const result = await resolveRuntimeCodexReasoningEffort(
    { model: 'gpt-6.3-astra' },
    {
      getCatalogue: async () => {
        throw Object.assign(new Error('synthetic-private'), { code: 'EACCES' });
      },
      log: message => messages.push(message),
    }
  );
  assert.equal(result.reasoningEffort, 'low');
  assert.match(messages[0], /EACCES/);
  assert.doesNotMatch(messages.join(' '), /synthetic-private/);
});
