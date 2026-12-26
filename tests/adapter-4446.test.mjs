// @hive-mind-test-suite default
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../experiments/issue-3837-installed-dependencies.mjs';

const dir = mkdtempSync(join(tmpdir(), 'hive-adapters-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.HIVE_MIND_STATE_DIR = join(dir, 'state');
process.env.HIVE_MIND_PARENT_SESSION_ID = 'managed';
process.env.HIVE_MIND_MODELS_HOT_LOAD = '0';
process.env.HOME = dir;
const binary = join(dir, 'client');
writeFileSync(binary, '#!/bin/sh\necho " --print --yolo --output-format json --conversation --settings "\n', { mode: 0o700 });
const tools = { agent: 'AgentCommand', codex: 'CodexCommand', gemini: 'GeminiCommand', opencode: 'OpenCodeCommand', qwen: 'QwenCommand', claude: 'ClaudeCommand', antigravity: 'Antigravity' };
for (const [tool, name] of Object.entries(tools)) {
  test(tool + ' prepares one current RAM instruction', { timeout: 15000 }, async () => {
    const adapter = await import('../src/lib/agents/tools/' + tool + '.mjs');
    const log = [];
    const result = await adapter['execute' + name]({ tempDir: dir, workspaceTmpDir: dir, branchName: 'main', owner: 'test', repo: 'test', prNumber: 2, issueNumber: 1, prompt: 'Check work', systemPrompt: 'Task RAM limit stale\nSystem', argv: { tool, model: 'local-test', think: 'off', dryRun: true, verbose: false }, log: async line => log.push(line), formatAligned: (_icon, label, value = '') => label + value, getResourceSnapshot: async () => ({ memory: '', load: '' }), feedbackLines: [], getLogFile: () => join(dir, 'log'), setLogFile: () => {}, [tool + 'Path']: binary, $: () => () => ({ code: 0, stdout: '', stderr: '' }) });
    assert.equal(result.preparedOnly, true, result.errorInfo?.message);
    const rendered = log.join('\n').match(/---BEGIN (SYSTEM|COMBINED) PROMPT---([\s\S]*?)---END \1 PROMPT---/)?.[2] || '';
    assert.equal((rendered.match(/Task RAM limit /g) || []).length, 1, JSON.stringify(result?.errorInfo) || log.slice(-1)[0]);
    assert.doesNotMatch(rendered, /Task RAM limit stale/);
    assert.match(rendered, /Current headroom/);
  });
}

test('agent-commander and task execution refresh the system instruction on resume', async () => {
  const { buildStartAgentArgs } = await import('../src/lib/cli/tasks/agent-command.mjs');
  const { buildAgentCommanderControllerOptions } = await import('../src/lib/agents/tools/agent-commander.mjs');
  const options = { tool: 'claude', workingDirectory: dir, tempDir: dir, prompt: 'Check work', systemPrompt: 'Task RAM limit stale\nSystem', model: 'sonnet', argv: { model: 'sonnet', resume: 'previous' } };
  const args = buildStartAgentArgs(options);
  const controller = buildAgentCommanderControllerOptions(options);
  for (const prompt of [controller.systemPrompt, args[args.indexOf('--system-prompt') + 1]]) {
    assert.equal(prompt.match(/Task RAM limit /g).length, 1);
    assert.doesNotMatch(prompt, /Task RAM limit stale/);
    assert.match(prompt, /Current headroom/);
  }
});
