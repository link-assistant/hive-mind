/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isToolSupported } from 'agent-commander';
import { AGENT_COMMANDER_TOOLS, buildAgentCommanderToolOptions, summarizeAgentCommanderResult } from '../src/lib/agents/tools/agent-commander.mjs';
import { defaultModels } from '../src/models/catalog.mjs';
import { mapModelForTool } from '../src/models/index.mjs';
import { VALID_ISOLATION_BACKENDS } from '../src/lib/docker/isolation/index.mjs';
import { buildUrl, getProvider, getSupportedProviders } from '../src/lib/git-hosting/index.mjs';
import { commentUrlFor } from '../src/lib/git-hosting/hosts.mjs';
import { statuses } from '../src/lib/git-hosting/checks.mjs';
import { statusesForHead } from '../src/ci-state/lib/provider.mjs';
import { summarizeCheckStates } from '../src/ci-state/lib/states.mjs';
import { formatCost } from '../src/lib/github/cost-info.mjs';
import { pullRequestIssueUrl } from '../src/lib/github/issues/pull-request-issue-url.mjs';
import { discoverTaskLinks } from '../src/lib/sessions/task-links.mjs';
import { serializeSessionInfo, deserializeSessionInfo } from '../src/lib/sessions/store.mjs';
import { observeMemory, publishMemoryReports } from '../src/lib/sessions/memory-report.mjs';
import { sessionEvidence } from '../src/hive-manager/task/lib/session-evidence.mjs';

async function exercise(provider, tool, isolationBackend, commander) {
  const context = { owner: 'owner', repo: 'project', provider, number: 41 };
  const prUrl = buildUrl({ ...context, type: 'pull' });
  const issueUrl = buildUrl({ ...context, type: 'issue', number: provider === 'github' ? 40 : 41 });
  assert.equal(await pullRequestIssueUrl(context, { closingIssuesReferences: [{ url: issueUrl }] }), issueUrl);
  const links = discoverTaskLinks('Issue URL: ' + issueUrl + '\nPR URL: ' + prUrl, context);
  assert.deepEqual(links, { issueUrl, prUrl });

  const api = getProvider(provider);
  const sha = 'current';
  api.client.list = async () => [{ github: { id: 1, context: 'test', state: 'failure' }, gitlab: { id: 1, name: 'test', status: 'failed', sha }, bitbucket: { key: 'test', state: 'FAILED', commit: { hash: sha } } }[provider]];
  const rows = await statuses(api, context, sha);
  const current = statusesForHead([{ sha, total_count: 1, statuses: rows }], sha);
  assert.equal(summarizeCheckStates(current).failedChecks.length, 1);
  assert.throws(() => statusesForHead([{ sha, total_count: 1, statuses: rows }], 'next'));

  const model = defaultModels[tool];
  assert.ok(mapModelForTool(tool, model));
  let pricingInfo = { providerTotalCostUSD: 0.125 };
  if (commander) {
    assert.ok(isToolSupported({ toolName: tool }));
    assert.ok(buildAgentCommanderToolOptions({ tool, model }, tool));
    const summary = summarizeAgentCommanderResult({ tool, model, result: { exitCode: 0, metadata: { success: true, ...pricingInfo } } });
    assert.equal(summary.success, true);
    pricingInfo = summary.pricingInfo;
  }
  assert.match(formatCost(null, null, pricingInfo), /0\.125/);
  const session = { tool, isolationBackend, operation: 'solve', resolvedIssueUrl: issueUrl, resolvedPullRequestUrl: prUrl };
  const status = { cgroupMemory: { oomKills: 1 } };
  observeMemory(session, status, { running: true });
  const cards = new Map();
  let inserts = 0;
  let marker;
  const publish = async ({ body, commentUrl, receipt, reconcile }) => {
    const url = commentUrlFor(prUrl, 1);
    if (!reconcile) {
      inserts++;
      marker = receipt;
      cards.set(url, body);
      throw Object.assign(new Error('stream disconnected'), { code: 'ECONNRESET' });
    }
    assert.equal(receipt, marker);
    if (!commentUrl) assert.equal(cards.get(url), body);
    else {
      assert.equal(commentUrl, url);
      cards.set(url, body);
    }
    return { posted: true, url };
  };
  assert.equal(await publishMemoryReports(session, { publish }), false);
  assert.equal(session.memoryReports[0].pending, true);
  assert.equal(session.memoryReports[0].warningUrl, undefined);
  const restored = deserializeSessionInfo(JSON.parse(JSON.stringify(serializeSessionInfo(session))));
  assert.equal(restored.tool, tool);
  assert.equal(restored.isolationBackend, isolationBackend);
  await publishMemoryReports(restored, { publish });
  assert.equal(restored.memoryReports[0].warningUrl, commentUrlFor(prUrl, 1));
  observeMemory(restored, status, { exitCode: 0 });
  await publishMemoryReports(restored, { publish });
  assert.equal(inserts, 1);
  assert.equal(cards.size, 1);
  assert.match([...cards.values()][0], /finished successfully/);
  const evidence = sessionEvidence(restored);
  assert.equal(evidence.issueUrl, issueUrl);
  assert.equal(evidence.prUrl, prUrl);
  assert.equal(evidence.memoryReports[0].warningUrl, commentUrlFor(prUrl, 1));
  assert.equal(evidence.memoryReports[0].exitCode, 0);
}

test('every registered host, solve tool, adapter and backend returns a complete lifecycle contract', async () => {
  const providers = getSupportedProviders();
  const modes = ['direct', ...VALID_ISOLATION_BACKENDS];
  const tools = Object.keys(defaultModels);
  assert.deepEqual(providers.sort(), ['bitbucket', 'github', 'gitlab']);
  assert.deepEqual(
    tools.filter(tool => !AGENT_COMMANDER_TOOLS.has(tool)),
    []
  );
  assert.deepEqual(modes.sort(), ['direct', 'docker', 'screen', 'tmux']);
  const completed = new Set();
  for (const host of providers)
    for (const backend of modes)
      for (const tool of tools)
        for (const commander of AGENT_COMMANDER_TOOLS.has(tool) ? [false, true] : [false]) {
          const key = [host, backend, tool, commander ? 'commander' : 'native'].join('/');
          try {
            await exercise(host, tool, backend, commander);
          } catch (error) {
            error.message = key + ' ' + error.message;
            throw error;
          }
          completed.add(key);
        }
  assert.equal(completed.size, providers.length * modes.length * (tools.length + AGENT_COMMANDER_TOOLS.size));
});

import { createJsonOutputStream } from 'agent-commander';
import { executeWithAgentCommander } from '../src/lib/agents/tools/agent-commander.mjs';
import { withWorkerCheckpoint } from '../src/lib/cli/tasks/worker-checkpoint.mjs';
import { createRetryProgressObserver } from '../src/lib/agents/tools/runtime/retry-progress.mjs';
import { WORKER_MARKER } from '../src/lib/sessions/worker-progress.mjs';

const pairs = {
  codex: [
    { type: 'item.started', item: { type: 'tool_call', tool: 'sleep', id: 'item_121' } },
    { type: 'item.completed', item: { id: 'item_121' } },
  ],
  claude: [
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'sleep 10' }, id: 'clock' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'clock' }] } },
  ],
  gemini: [
    { type: 'tool_use', tool_name: 'run_shell_command', parameters: { command: 'sleep 10' }, tool_id: 'clock' },
    { type: 'tool_result', tool_id: 'clock' },
  ],
  opencode: ['running', 'completed'].map(status => ({ type: 'tool_use', part: { callID: 'clock', tool: 'bash', state: { status, input: { command: 'sleep 10' } } } })),
  antigravity: ['RUNNING', 'DONE'].map(state => ({ event: 'step_update', step_update: { step_index: 1, state, tool_info: { name: 'run_command', parameters: { command: 'sleep 10' } } } })),
};
pairs.qwen = pairs.claude;
pairs.agent = [
  { type: 'tool_use', id: 'clock', name: 'bash', input: { command: 'sleep 10' } },
  { type: 'tool_result', id: 'clock' },
];
for (const [tool, events] of Object.entries(pairs))
  test(tool + ' native observation and commander stream retain typed sleep until the matching result', async () => {
    const records = [];
    const log = async line => {
      if (line.startsWith(WORKER_MARKER)) records.push(JSON.parse(line.slice(WORKER_MARKER.length)));
    };
    const check = () => {
      assert.ok(records.some(r => r.wait === 'sleep'));
      assert.equal(records.at(-1).wait, undefined);
      records.length = 0;
    };
    const progress = createRetryProgressObserver({ tool, budget: { recordProgress: () => false } });
    await withWorkerCheckpoint({ log }, async () => events.forEach(event => progress.observe(event)));
    check();
    if (!AGENT_COMMANDER_TOOLS.has(tool)) return;
    const agentCommanderModule = {
      isToolSupported,
      agent: () => ({
        start: async ({ onMessage }) => {
          const stream = createJsonOutputStream({ onMessage: ({ message }) => onMessage(message) });
          for (const event of events) {
            const line = JSON.stringify(event);
            stream.process({ chunk: line.slice(0, 6) });
            stream.process({ chunk: line.slice(6) + '\n' });
          }
          stream.flush();
        },
        stop: async () => ({ exitCode: 0, metadata: { success: true } }),
      }),
    };
    const argv = { tool, model: defaultModels[tool], codexPath: '/nonexistent/isolated-codex' };
    const promptModule = { buildUserPrompt: () => 'example', buildSystemPrompt: () => 'fixture' };
    await executeWithAgentCommander({ agentCommanderModule, argv, log, promptModule });
    check();
  });

test('agy alias uses installed commander, sends effort and resume and accounts for tool events', { timeout: 15000 }, async () => {
  const { fileURLToPath } = await import('node:url');
  const argv = { tool: 'agy', antigravityPath: fileURLToPath(new URL('../experiments/issue-4461/stream-fixture.mjs', import.meta.url)), model: 'gemini-3.1-pro', think: 'high', resume: 'resuming' };
  const promptModule = { buildSystemPrompt: () => 'system', buildUserPrompt: () => 'test' };
  const result = await executeWithAgentCommander({ argv, log: async () => {}, tempDir: process.cwd(), promptModule });
  assert.equal(result.success, true);
  assert.equal(result.sessionId, 'resuming');
  assert.equal(result.toolUseCount, 1);
  assert.equal(result.resultSummary, 'finished');
  assert.equal(result.streamTokenUsage.inputTokens, 8);
  assert.equal(result.publicPricingEstimate, null);
});

test('commander requires a terminal Antigravity result and cancels an interrupted launch once', async () => {
  let cancelled = 0;
  const params = { argv: { tool: 'antigravity', model: 'auto' }, log: async () => {}, promptModule: { buildSystemPrompt: () => '', buildUserPrompt: () => 'example' }, agentCommanderModule: { isToolSupported, agent: () => ({ start: async () => {}, cancel: async () => cancelled++, stop: async () => ({ exitCode: 0, metadata: { success: true } }) }) } };
  assert.equal((await executeWithAgentCommander(params)).success, false);
  await assert.rejects(
    executeWithAgentCommander({
      ...params,
      signal: new AbortController().signal,
      agentCommanderModule: {
        isToolSupported,
        agent: () => ({
          start: async () => {
            throw Error('start failed');
          },
        }),
      },
    }),
    /start failed/
  );
  const controller = new AbortController();
  await assert.rejects(executeWithAgentCommander({ ...params, signal: controller.signal, agentCommanderModule: { isToolSupported, agent: () => ({ start: async () => controller.abort(), cancel: async () => cancelled++ }) } }), { name: 'AbortError' });
  assert.equal(cancelled, 1);
});
