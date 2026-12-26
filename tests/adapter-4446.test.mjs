// @hive-mind-test-suite default
import { $ } from 'command-stream';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../experiments/issue-3837-installed-dependencies.mjs';

const dir = mkdtempSync(join(tmpdir(), 'hive-adapters-'));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.HIVE_MIND_STATE_DIR = join(dir, 'state');
process.env.HIVE_MIND_PARENT_SESSION_ID = 'managed';
process.env.HIVE_MIND_MODELS_HOT_LOAD = '0';
process.env.HOME = dir;
const session = '4446aaaa-0000-4000-8000-000000000000';
const tools = { agent: 'AgentCommand', codex: 'CodexCommand', gemini: 'GeminiCommand', opencode: 'OpenCodeCommand', qwen: 'QwenCommand', claude: 'ClaudeCommand', antigravity: 'Antigravity' };
for (const [tool, name] of Object.entries(tools)) {
  for (const mode of ['prepare', 'launch', 'resume'])
    test(tool + ' delivers one current RAM instruction on ' + mode, { timeout: 15000 }, async () => {
      // Record exactly what reached the process. No remote model, pricing lookup
      // or credentials are needed. Only clients that read a prompt use stdin.
      const binary = join(dir, tool + '-' + mode);
      const output = binary + '-prompt';
      writeFileSync(
        binary,
        `#!/bin/sh
case "$1" in
  --help|--version) echo ' --print --yolo --output-format json --conversation --settings '; exit 0;;
esac
printf '%s\\n' "$@" > "$0-prompt"
case '${tool}' in
  codex|agent|gemini|opencode) cat >> "$0-prompt" ;;
esac
echo '{"type":"result","subtype":"success","result":"Done.","is_error":false,"num_turns":1,"total_cost_usd":0}'
`,
        { mode: 0o700 }
      );
      const adapter = await import('../src/lib/agents/tools/' + tool + '.mjs');
      const log = [];
      const result = await adapter['execute' + name]({
        tempDir: dir,
        workspaceTmpDir: dir,
        branchName: 'main',
        owner: 'test',
        repo: 'test',
        prNumber: 2,
        issueNumber: 1,
        prompt: 'Check work',
        systemPrompt: 'Task RAM limit stale\nSystem',
        argv: { tool, model: 'local-test', think: 'off', dryRun: mode === 'prepare', resume: mode === 'resume' ? session : undefined, verbose: false },
        log: async line => log.push(line),
        formatAligned: (_icon, label, value = '') => label + value,
        getResourceSnapshot: async () => ({ memory: '', load: '' }),
        feedbackLines: [],
        getLogFile: () => join(dir, 'log'),
        setLogFile: () => {},
        [tool + 'Path']: binary,
        calculatePricing: async () => ({ totalCostUSD: 0 }),
        $:
          options =>
          (strings, ...values) => {
            assert.ok(
              values.flat().some(value => String(value).includes(binary)),
              'only execute the local client fixture'
            );
            return $(options)(strings, ...values);
          },
      });
      let rendered;
      if (mode === 'prepare') {
        assert.equal(result.preparedOnly, true, result.errorInfo?.message);
        rendered = log.join('\n').match(/---BEGIN (SYSTEM|COMBINED) PROMPT---([\s\S]*?)---END \1 PROMPT---/)?.[2] || '';
      } else {
        rendered = readFileSync(output, 'utf8');
        assert.equal(rendered.includes(session), mode === 'resume');
        if (tool === 'qwen' || tool === 'claude') assert.match(rendered, /--append-system-prompt\nTask RAM limit /);
        else if (tool !== 'antigravity') assert.match(rendered, /Task RAM limit [^\n]+\n[\s\S]*Check work/);
        else assert.match(rendered, /--print=(?:\/goal )?Task RAM limit /);
      }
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
