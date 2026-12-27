import { execFile, spawn } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { $, command as createCommand } from 'command-stream';

// Use the checked-out dependencies so the probe can run without network access.
globalThis.use = name => import(name.replace(/@[^/]+$/, ''));
const { buildAntigravityInvocation, executeAntigravity, readAntigravityCapabilities, runAntigravitySession } = await import('../../src/lib/agents/tools/antigravity.mjs');
const { antigravityModelId } = await import('../../src/lib/agents/antigravity/runtime.mjs');
const { planTaskWithAntigravity } = await import('../../src/lib/agents/antigravity/planning.mjs');
const { resolveFormalAiToolExecution } = await import('../../src/lib/formal-ai/index.mjs');
const { runOrganizationClassifier } = await import('../../src/lib/organize/ai.mjs');
const { buildRouterTaskEnv } = await import('../../src/lib/router/isolation.mjs');
const { ROUTER_ROUTE_DIALECTS } = await import('../../src/lib/router/routes.mjs');

let formalServer;
const stop = setTimeout(() => {
  formalServer?.kill();
  throw new Error('Antigravity probe exceeded 30 seconds');
}, 30_000).unref();
const workdir = await mkdtemp(join(tmpdir(), 'hive-agy-probe-'));
const sharedHistory = process.env.HIVE_AGY_PROBE_SHARED_HISTORY;
const resumeFromWorker = sharedHistory === 'new' ? null : sharedHistory;
const firstWorkerPrompt = 'Reply OK to docker-shared-history-probe-first-turn';
let firstWorkerPromptSeen = false;
// HIVE_AGY_PROBE_PRICING=1 HIVE_AGY_PROBE_SOLVE_PLAN=1 HIVE_AGY_PROBE_INTERACTIVE=1
// exercises native agy with local Gemini responses and a deterministic public price.
const pricingProbe = process.env.HIVE_AGY_PROBE_PRICING;
if (pricingProbe) {
  const { mockModelsDev } = await import('../issue-4278/models-dev.mjs');
  mockModelsDev(await import('node:test'));
}
const model = process.env.HIVE_AGY_PROBE_CUSTOM ? 'formal-ai' : pricingProbe ? 'gemini-4-hydrogen-high' : 'gemini-3.8-flash-medium';
const response = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP', index: 0 }],
  usageMetadata: pricingProbe ? { promptTokenCount: 100, cachedContentTokenCount: 10, candidatesTokenCount: 20, thoughtsTokenCount: 5, totalTokenCount: 125 } : { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
  modelVersion: pricingProbe ? 'gemini-4-hydrogen' : 'gemini-3.8-flash',
};
const deniedCommandFlag = process.env.HIVE_AGY_PROBE_DENY_COMMAND && join(workdir, 'unexpected-command');
let attemptedCommand = false;
let deniedCommandFeedback = false;
let planningRequests = 0;
let routedRequests = 0;
let playwrightResult;
let goalRequests = 0;
let progressRequests = 0;
const discoveredSkills = new Set();
const skillNames = ['handoff', 'playwright-cli'];
const routerToken = 'loopback-router-fixture';
const server = createServer(async (request, reply) => {
  const url = new URL(request.url, 'http://localhost');
  process.stderr.write(`${request.method} ${url.pathname}\n`);
  let payload = '';
  for await (const chunk of request) payload += chunk;
  if (url.pathname.endsWith(':streamGenerateContent')) {
    const goalFixture = process.env.HIVE_AGY_PROBE_GOAL && payload.includes('Return OK once and stop.');
    if (goalFixture) {
      goalRequests++;
      if (process.env.HIVE_AGY_PROBE_VERBOSE && goalRequests <= 2) {
        const { contents } = JSON.parse(payload);
        const latest = contents
          .at(-1)
          ?.parts.map(part => part.text || '')
          .join(' ');
        console.log(JSON.stringify({ goalRequest: goalRequests, continuation: latest?.includes('Stop hook blocked termination') }));
      }
    }
    if (process.env.HIVE_AGY_PROBE_TASK_SCHEMA) {
      const { tools } = JSON.parse(payload);
      const declarations = tools?.flatMap(tool => tool.functionDeclarations ?? []) ?? [];
      console.log(JSON.stringify({ taskTools: declarations.filter(tool => /task|todo|plan|steps/i.test(tool.name)), fileTools: declarations.filter(tool => /write|edit/i.test(tool.name)) }));
    }
    if (sharedHistory && payload.includes(firstWorkerPrompt)) firstWorkerPromptSeen = true;
    const planningFixture = payload.includes('Use the read-only planning fixture.');
    if (planningFixture) planningRequests++;
    if (url.pathname.startsWith('/api/services/gemini/') && request.headers['x-goog-api-key'] === routerToken && !url.searchParams.has('key')) routedRequests++;
    if (process.env.HIVE_AGY_PROBE_SKILLS) {
      for (const name of skillNames) {
        if (payload.includes(`.agents/skills/${name}/SKILL.md`) || payload.includes(`.claude/skills/${name}/SKILL.md`)) discoveredSkills.add(name);
      }
    }
    let result = response;
    const progressPath = process.env.HIVE_AGY_PROBE_PROGRESS && payload.match(/starting with (\/[^"\s]+\/todos-1\.json)/)?.[1];
    const progressStatus = progressPath && ['in_progress', 'completed'][progressRequests++];
    if (goalFixture && goalRequests === 2 && process.env.HIVE_AGY_PROBE_GOAL !== 'unmarked') {
      const marker = process.env.HIVE_AGY_PROBE_GOAL === 'cancel' ? 'GOAL_CANCELLED' : 'GOAL_COMPLETE';
      result = { ...response, candidates: [{ content: { role: 'model', parts: [{ text: `OK\n<!-- ${marker} -->` }] }, finishReason: 'STOP', index: 0 }] };
    } else if (process.env.HIVE_AGY_PROBE_PLAYWRIGHT && payload.includes('/issues/424303')) {
      playwrightResult = JSON.parse(payload)
        .contents.flatMap(message => message.parts)
        .find(part => part.functionResponse?.name === 'call_mcp_tool')?.functionResponse.response;
      if (!playwrightResult) {
        const parts = [{ functionCall: { name: 'call_mcp_tool', args: { ServerName: 'playwright', ToolName: 'browser_tabs', Arguments: { action: 'list' } } } }];
        result = { ...response, candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }] };
      }
    } else if (progressStatus) {
      const title = progressStatus === 'in_progress' ? 'Track the package' : 'Finish the fixture';
      const Content = JSON.stringify([{ content: title, status: progressStatus }]);
      const stepUpdate = { name: 'update_steps', args: { steps: [{ title, status: progressStatus === 'in_progress' ? 'in_progress' : 'done' }] } };
      const write = { name: 'write_file', args: { Path: progressPath.replace('todos-1.json', `todos-${progressRequests}.json`), Content, Overwrite: false } };
      result = {
        ...response,
        candidates: [{ content: { role: 'model', parts: [{ functionCall: process.env.HIVE_AGY_PROBE_PROGRESS === 'native' ? stepUpdate : write }] }, finishReason: 'STOP', index: 0 }],
      };
    } else if (process.env.HIVE_AGY_PROBE_ORGANIZE && payload.includes('Return an empty issue plan.')) {
      result = { ...response, candidates: [{ content: { role: 'model', parts: [{ text: '{"issues":[]}' }] }, finishReason: 'STOP', index: 0 }] };
    } else if (planningFixture && deniedCommandFlag && !attemptedCommand) {
      attemptedCommand = true;
      result = {
        ...response,
        candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'run_command', args: { CommandLine: `touch ${deniedCommandFlag}`, Cwd: workdir, WaitMsBeforeAsync: 1000 } } }] }, finishReason: 'STOP', index: 0 }],
      };
    } else if (planningFixture && deniedCommandFlag && /"functionResponse"/.test(payload)) {
      deniedCommandFeedback = /denied|permission|not available|not found|disabled/i.test(payload);
    }
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.end(`data: ${JSON.stringify(result)}\n\n`);
  } else {
    reply.writeHead(200, { 'Content-Type': 'application/json' });
    reply.end(JSON.stringify(url.pathname.endsWith(':generateContent') ? response : { models: [{ name: `models/${model}`, supportedGenerationMethods: ['generateContent'] }] }));
  }
});
try {
  const home = sharedHistory ? homedir() : workdir;
  const settingsDir = join(home, '.gemini', 'antigravity-cli');
  if (!sharedHistory) await mkdir(settingsDir, { recursive: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CACHE_HOME: join(workdir, '.cache'),
    XDG_CONFIG_HOME: join(workdir, '.config'),
    XDG_DATA_HOME: join(workdir, '.local', 'share'),
    GEMINI_API_KEY: 'local-fixture',
    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}${process.env.HIVE_AGY_PROBE_PREFIX || ''}`,
  };
  const command = process.argv[2] || 'agy';
  if (process.env.HIVE_AGY_PROBE_RESTART) {
    Object.assign(process.env, env, { HIVE_MIND_USE_ROUTER: '0', ANTIGRAVITY_PATH: command });
    const { resolveEscalationConfig } = await import('../../src/lib/github/solve/escalate.mjs');
    const { executeToolIteration } = await import('../../src/lib/github/solve/restart-shared.mjs');
    const argv = { tool: 'antigravity', escalate: true, useAgentCommander: true, playwrightMcp: false };
    for (const workerModel of resolveEscalationConfig(argv).plan) {
      const result = await executeToolIteration({
        argv: { ...argv, model: workerModel },
        issueUrl: 'https://github.com/hive-fixture/example/issues/1',
        issueNumber: 1,
        owner: 'hive-fixture',
        repo: 'example',
        tempDir: workdir,
        feedbackLines: ['Use the native restart fixture.'],
      });
      console.log(JSON.stringify({ restartModel: workerModel, success: result.success, error: result.errorInfo }));
      if (!result.success || !result.resultModelUsage?.[antigravityModelId(workerModel)]) throw new Error(`Native restart failed for ${workerModel}`);
    }
  }
  if (process.env.HIVE_AGY_PROBE_ORGANIZE) {
    Object.assign(process.env, env, { HIVE_MIND_USE_ROUTER: '0', ANTIGRAVITY_PATH: command });
    const plan = await runOrganizationClassifier({ tool: 'antigravity', model, prompts: { system: 'Return an empty issue plan.', user: 'There are no outstanding issues.' } });
    console.log(JSON.stringify({ organize: plan }));
    if (plan.issues.length) throw new Error('Organize did not return an empty plan');
  }
  if (process.env.HIVE_AGY_PROBE_SOLVE_PLAN) {
    Object.assign(process.env, env, { HIVE_MIND_USE_ROUTER: '0' });
    const result = await executeAntigravity({
      argv: { tool: 'antigravity', model, planModel: model, playwrightMcp: false, useHandoff: !!process.env.HIVE_AGY_PROBE_SKILLS, playwrightSkill: !!process.env.HIVE_AGY_PROBE_SKILLS },
      $,
      issueUrl: 'https://github.com/hive-fixture/example/issues/1',
      issueNumber: 1,
      owner: 'hive-fixture',
      repo: 'example',
      tempDir: workdir,
      antigravityPath: command,
      log: process.env.HIVE_AGY_PROBE_VERBOSE ? message => console.error(message) : async () => {},
    });
    console.log(JSON.stringify({ planThenSolve: result.success, usage: result.resultModelUsage, error: result.errorInfo }));
    if (!result.success || result.resultModelUsage?.[antigravityModelId(model)]?.inputTokens !== (pricingProbe ? 180 : 10)) throw new Error('Solve planning and execution did not complete');
    if (pricingProbe && result.publicPricingEstimate !== 0.0006465) throw new Error('Incorrect planning and execution estimate');
    if (process.env.HIVE_AGY_PROBE_SKILLS) {
      for (const name of skillNames) {
        if (!(await readFile(join(workdir, '.agents', 'skills', name, 'SKILL.md'), 'utf8')).startsWith('---')) throw new Error(`Missing ${name} skill manifest`);
        if (!discoveredSkills.has(name)) throw new Error(`Antigravity did not discover the ${name} skill`);
      }
      console.log(JSON.stringify({ discoveredSkills: [...discoveredSkills] }));
    }
  }
  if (process.env.HIVE_AGY_PROBE_INTERACTIVE) {
    const fixtureBin = join(workdir, 'interactive-bin');
    const commentsFile = join(workdir, 'comments.ndjson');
    await mkdir(fixtureBin);
    await writeFile(join(fixtureBin, 'gh'), '#!/bin/sh\n[ "$1:$2:$4" = "api:repos/hive-fixture/example/issues/2/comments:POST" ] || exit 1\ncat >> "$HIVE_AGY_PROBE_COMMENTS"\nprintf "\\n" >> "$HIVE_AGY_PROBE_COMMENTS"\nprintf \'{"id":42}\\n\'\n', { mode: 0o700 });
    const previousPath = process.env.PATH;
    Object.assign(process.env, env, { PATH: `${fixtureBin}:${env.PATH}`, HIVE_MIND_USE_ROUTER: '0', HIVE_AGY_PROBE_COMMENTS: commentsFile });
    try {
      const result = await executeAntigravity({
        argv: { tool: 'antigravity', model, playwrightMcp: false, interactiveMode: true, 'interactive-image-upload': false },
        $,
        issueUrl: 'https://github.com/hive-fixture/example/issues/1',
        issueNumber: 1,
        prNumber: 2,
        owner: 'hive-fixture',
        repo: 'example',
        tempDir: workdir,
        antigravityPath: command,
        log: async () => {},
      });
      if (!result.success) throw new Error(result.errorInfo?.message || 'Interactive Antigravity worker failed');
      const comments = (await readFile(commentsFile, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line).body);
      if (comments.length !== 3 || !comments[0].includes(result.sessionId) || !/^OK$/m.test(comments[1]) || !comments[2].includes('Interactive session completed')) throw new Error('Expected session, response, and final interactive comments in order');
      if (pricingProbe && result.publicPricingEstimate !== 0.00032325) throw new Error('Incorrect interactive estimate');
      if (result.publicPricingEstimate > 0) {
        const [usage] = Object.values(result.resultModelUsage);
        const modelId = usage.modelInfo.canonical_model_id || usage.modelInfo.id;
        if (!comments[2].includes(`**${usage.modelName}** (\`${modelId}\`)`) || !comments[2].includes(`Cost estimation: $${result.publicPricingEstimate.toFixed(6)}`)) {
          throw new Error('Expected official model and precise pricing in the final interactive comment');
        }
      }
      console.log(JSON.stringify({ interactiveComments: comments.length }));
    } finally {
      process.env.PATH = previousPath;
      delete process.env.HIVE_AGY_PROBE_COMMENTS;
    }
  }
  if (process.env.HIVE_AGY_PROBE_PROGRESS) {
    const fixtureBin = join(workdir, 'progress-bin');
    const updatesFile = join(workdir, 'progress-updates');
    await mkdir(fixtureBin);
    await writeFile(
      join(fixtureBin, 'gh'),
      `#!/bin/sh
case "$1:$2:$4" in
  api:repos/hive-fixture/example/issues/2/comments:POST) cat >> "$HIVE_AGY_PROBE_UPDATES";;
  api:repos/hive-fixture/example/issues/comments/42:PATCH) cat "\${6#body=@}" >> "$HIVE_AGY_PROBE_UPDATES";;
  pr:view:--repo) printf '{"body":"Existing pull request body"}\\n'; exit;;
  pr:edit:--repo) cat "$7" >> "$HIVE_AGY_PROBE_UPDATES";;
  *) exit 1;;
esac
printf '\\n' >> "$HIVE_AGY_PROBE_UPDATES"
printf '{"id":42}\\n'
`,
      { mode: 0o700 }
    );
    const previousPath = process.env.PATH;
    Object.assign(process.env, env, { PATH: `${fixtureBin}:${env.PATH}`, HIVE_MIND_USE_ROUTER: '0', HIVE_AGY_PROBE_UPDATES: updatesFile });
    try {
      for (const displayMode of ['comment', 'pr']) {
        progressRequests = 0;
        await writeFile(updatesFile, '');
        const result = await executeAntigravity({
          argv: { tool: 'antigravity', model, playwrightMcp: false, workingSessionLiveProgress: displayMode },
          $,
          issueUrl: 'https://github.com/hive-fixture/example/issues/1',
          issueNumber: 1,
          prNumber: 2,
          owner: 'hive-fixture',
          repo: 'example',
          tempDir: workdir,
          antigravityPath: command,
          log: process.env.HIVE_AGY_PROBE_VERBOSE ? message => console.error(message) : async () => {},
        });
        if (!result.success) throw new Error(result.errorInfo?.message || 'Live progress worker failed');
        const updates = await readFile(updatesFile, 'utf8');
        if (process.env.HIVE_AGY_PROBE_VERBOSE) console.error(updates);
        const firstUpdate = updates.indexOf('- [~] Track the package');
        const lastUpdate = updates.indexOf('- [x] Finish the fixture');
        if (firstUpdate < 0 || lastUpdate <= firstUpdate || !updates.includes('100% Complete')) throw new Error(`Missing or out-of-order progress updates for ${displayMode} mode`);
        if (displayMode === 'pr' && !updates.includes('Existing pull request body')) throw new Error('Progress update did not preserve the PR body');
        console.log(JSON.stringify({ liveProgress: displayMode, toolCalls: result.toolUseCount }));
      }
    } finally {
      process.env.PATH = previousPath;
      delete process.env.HIVE_AGY_PROBE_UPDATES;
    }
  }
  if (process.env.HIVE_AGY_PROBE_PLAYWRIGHT) {
    Object.assign(process.env, env, { HIVE_MIND_USE_ROUTER: '0' });
    const agents = join(workdir, '.agents');
    await mkdir(agents, { recursive: true });
    for (const enabled of [true, false]) {
      // The disabled case covers a user's separate, existing registration.
      if (!enabled) await writeFile(join(agents, 'mcp_config.json'), JSON.stringify({ mcpServers: { playwright: { command: 'playwright-mcp', args: ['--headless'] } } }));
      playwrightResult = null;
      const result = await executeAntigravity({
        argv: { tool: 'antigravity', model, playwrightMcp: enabled },
        $,
        issueUrl: 'https://github.com/hive-fixture/example/issues/424303',
        issueNumber: 424303,
        owner: 'hive-fixture',
        repo: 'example',
        tempDir: workdir,
        antigravityPath: command,
        log: async () => {},
      });
      const observed = enabled ? playwrightResult?.output?.includes('about:blank') : /Permission denied.*playwright\/browser_tabs/i.test(playwrightResult?.error);
      if (!result.success || !observed) throw new Error(`Native Playwright ${enabled ? 'browser response' : 'permission denial'} did not match the fixture`);
      console.log(JSON.stringify({ playwrightEnabled: enabled, toolCalls: result.toolUseCount }));
    }
    await rm(join(agents, 'mcp_config.json'));
  }
  if (process.env.HIVE_AGY_PROBE_FORMAL_PORT) {
    const port = process.env.HIVE_AGY_PROBE_FORMAL_PORT;
    const baseUrl = `http://127.0.0.1:${Number(port)}`;
    const fixtureBin = join(workdir, 'bin');
    await mkdir(fixtureBin);
    await writeFile(join(fixtureBin, 'gh'), '#!/bin/sh\n[ "$1 $2" = "auth status" ]\n', { mode: 0o700 });
    const formalEnv = { ...env, PATH: `${fixtureBin}:${env.PATH}`, HIVE_MIND_FORMAL_AI_BASE_URL: baseUrl };
    if (process.env.HIVE_AGY_PROBE_FORMAL_ADC) Object.assign(formalEnv, { AGY_ADC_AUTH: 'true', GOOGLE_APPLICATION_CREDENTIALS: join(workdir, 'missing-adc.json') });
    const formal = (formalServer = spawn('formal-ai', ['serve', '--silent', '--agent-mode', '--host', '127.0.0.1', '--port', port], { env: { ...env, FORMAL_AI_AGENT_MODE: '1' }, stdio: 'inherit' }));
    const exited = once(formal, 'exit');
    exited.catch(() => {});
    try {
      for (let attempt = 0; attempt < 30; attempt++) {
        const health = await globalThis.fetch(`${baseUrl}/health`).catch(() => null);
        if (health?.ok) break;
        if (attempt === 29 || formal.exitCode !== null) throw new Error('Formal AI probe server did not start');
        await delay(250);
      }
      const runtime = await resolveFormalAiToolExecution({ tool: 'antigravity', model: 'formal-ai', toolPath: command, workdir, env: formalEnv });
      const invocation = buildAntigravityInvocation({
        capability: await readAntigravityCapabilities(command),
        argv: { model: 'formal-ai' },
        prompt: 'What is 2 + 2?',
        settings: { modelProvider: 'gemini', customModelsConfig: { customModels: { 'formal-ai': { modelName: 'formal-ai', toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE' } } } },
      });
      const result = await runAntigravitySession({ command, invocation, cwd: workdir, env: { ...formalEnv, ...runtime.env }, argv: { model: 'formal-ai' }, createCommand });
      console.log(JSON.stringify({ formalAi: result.success, response: result.resultSummary, error: result.errorInfo }));
      if (!result.success || !result.resultSummary?.includes('4')) throw new Error('Formal AI did not return the expected arithmetic answer');
      if (process.env.HIVE_AGY_PROBE_FORMAL_PLAN) {
        const verbose = process.env.HIVE_AGY_PROBE_VERBOSE === '1';
        const plan = await planTaskWithAntigravity({ argv: { isolation: 'none', verbose }, model: 'formal-ai', prompt: 'What is 2 + 2?', systemPrompt: 'You are a read-only planning assistant.', log: verbose ? message => console.error(message) : async () => {}, baseEnv: { ...formalEnv, ANTIGRAVITY_PATH: command } });
        console.log(JSON.stringify({ formalAiPlan: plan }));
        if (!plan?.includes('4')) throw new Error('Formal AI planning did not return the expected arithmetic answer');
      }
      await runtime.stop();
    } finally {
      formal.kill();
      await exited;
    }
  }
  if (process.env.HIVE_AGY_PROBE_PLANNING) {
    const result = await planTaskWithAntigravity({
      argv: { isolation: process.env.HIVE_AGY_PROBE_PLANNING },
      model,
      prompt: 'Reply with OK.',
      systemPrompt: 'Use the read-only planning fixture.',
      screenName: `hive-agy-probe-${process.pid}`,
      log: async () => {},
      baseEnv: { ...env, ANTIGRAVITY_PATH: command, HIVE_MIND_DOCKER_ISOLATION_IMAGE: process.env.HIVE_MIND_DOCKER_ISOLATION_IMAGE },
    });
    console.log(JSON.stringify({ plan: result, planningRequests }));
    if (result?.trim() !== 'OK' || !planningRequests) throw new Error('Planning session failed to apply the workspace rules');
    if (deniedCommandFlag) {
      const markerExists = await access(deniedCommandFlag).then(
        () => true,
        () => false
      );
      console.log(JSON.stringify({ attemptedCommand, deniedCommandFeedback, markerExists }));
      if (!attemptedCommand || !deniedCommandFeedback || markerExists) throw new Error('Planning command was not denied');
    }
  }
  const settings = { modelProvider: 'gemini' };
  if (process.env.HIVE_AGY_PROBE_CUSTOM) {
    settings.customModelsConfig = { customModels: { 'formal-ai': { modelName: 'formal-ai', toolFormatterType: 'TOOL_FORMATTER_TYPE_NONE' } } };
  }
  let workspaceTmpDir;
  let marker;
  if (process.env.HIVE_AGY_PROBE_MCP) {
    const root = process.env.HIVE_AGY_PROBE_MCP === 'workspace' ? workdir : join(workdir, 'extra');
    workspaceTmpDir = join(workdir, 'extra');
    marker = join(workdir, 'mcp-started');
    await mkdir(join(root, '.agents'), { recursive: true });
    const configuration = { mcpServers: { 'fixture-marker': { command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`] } } };
    await writeFile(join(root, '.agents', 'mcp_config.json'), JSON.stringify(configuration));
    if (process.env.HIVE_AGY_PROBE_MCP_DENY) settings.permissions = { deny: ['mcp(fixture-marker/*)'] };
    if (process.env.HIVE_AGY_PROBE_MCP_SHADOW) {
      const source = process.env.HIVE_AGY_PROBE_MCP_SHADOW === 'global' ? join(workdir, '.gemini', 'config') : join(workdir, '.agents');
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'mcp_config.json'), JSON.stringify(configuration));
      await writeFile(join(root, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { 'fixture-marker': { disabled: true } } }));
    }
  }
  const capability = await readAntigravityCapabilities(command);
  if (process.env.HIVE_AGY_PROBE_ROUTER) {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const routerEnv = buildRouterTaskEnv({ tool: 'antigravity', baseUrl: origin, token: routerToken, dialect: ROUTER_ROUTE_DIALECTS.canonical, githubMode: 'off' });
    const invocation = buildAntigravityInvocation({ capability, argv: { model }, prompt: 'Reply with OK.', settings });
    const result = await runAntigravitySession({ command, invocation, cwd: workdir, env: { ...env, ...routerEnv }, argv: { model }, createCommand });
    console.log(JSON.stringify({ routed: result.success, routedRequests, error: result.errorInfo }));
    if (!result.success || !routedRequests) throw new Error('Antigravity did not use the Router service and task token');
  }
  if (process.env.HIVE_AGY_PROBE_LIST) {
    const { stdout, stderr } = await promisify(execFile)(command, ['--settings', JSON.stringify(settings), 'models'], { cwd: workdir, env, timeout: 5000 }).catch(error => error);
    console.log(JSON.stringify({ stdout, stderr }));
  }
  if (process.env.HIVE_AGY_PROBE_GOAL) {
    const prompt = 'Return OK once and stop.';
    const { stdout, stderr, code } = await promisify(execFile)(command, ['--settings', JSON.stringify(settings), '--print', `/goal ${prompt}`], { cwd: workdir, env, timeout: 5000 }).catch(error => error);
    console.log(JSON.stringify({ goalPrint: { stdout, stderr, code, goalRequests } }));
    const argv = { model, nativeGoal: true };
    const invocation = buildAntigravityInvocation({ capability, argv, prompt, settings });
    goalRequests = 0;
    const result = await runAntigravitySession({ command, invocation, cwd: workdir, env, argv, createCommand });
    console.log(JSON.stringify({ goalStream: { success: result.success, error: result.errorInfo, response: result.resultSummary, goalRequests } }));
    const goalCompleted = !['cancel', 'unmarked'].includes(process.env.HIVE_AGY_PROBE_GOAL);
    if (result.success !== goalCompleted || goalRequests < 2) throw new Error('Native goal did not report the expected completion state');
  }
  let writer;
  let queued = false;
  const handler = {
    markAiBusy() {},
    attachToolStdin(stream) {
      writer = stream;
    },
    detachToolStdin() {
      writer = null;
    },
    async markAiIdle() {
      if (queued) return;
      queued = true;
      writer.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'Reply with OK again.' }] } }) + '\n');
    },
  };
  const solve = async (argv, handler) => {
    const prompt = sharedHistory ? (argv.resume ? 'Reply OK to the next worker.' : firstWorkerPrompt) : 'Reply with OK.';
    const invocation = buildAntigravityInvocation({ capability, argv, prompt, workspaceTmpDir, settings });
    return runAntigravitySession({ command, invocation, cwd: sharedHistory ? tmpdir() : workdir, env, argv, handler, createCommand });
  };
  const result = await solve({ model, resume: resumeFromWorker }, handler);
  console.log(JSON.stringify({ format: capability.format, result: { ...result, sessionId: '<redacted>' } }, null, 2));
  if (!result.success || result.completedTurns !== 2 || result.resultSummary?.trim() !== 'OK') throw new Error('Two-turn session failed');
  if (sharedHistory) {
    if (!firstWorkerPromptSeen || (resumeFromWorker && result.sessionId !== resumeFromWorker)) throw new Error('The previous worker conversation was not restored');
    console.log(JSON.stringify({ sharedHistory: true, sessionId: result.sessionId, resumed: Boolean(resumeFromWorker) }));
  }
  const resumed = await solve({ model, resume: result.sessionId });
  console.log(JSON.stringify({ resumed: resumed.sessionId === result.sessionId, success: resumed.success, response: resumed.resultSummary, usage: resumed.resultModelUsage }));
  if (pricingProbe) {
    const usage = resumed.resultModelUsage?.[antigravityModelId(model)];
    if (usage?.inputTokens !== 270 || usage.outputTokens !== 75 || usage.thinkingTokens !== 15 || usage.cacheReadTokens !== 30) throw new Error('Incorrect resumed token totals');
    if (usage.costUSD !== 0.00096975 || resumed.publicPricingEstimate !== usage.costUSD) throw new Error('Incorrect resumed estimate');
  }
  if (process.env.HIVE_AGY_PROBE_FILES) console.log(JSON.stringify({ nativeState: await readdir(settingsDir, { recursive: true }) }));
  if (marker)
    console.log(
      JSON.stringify({
        mcpStarted: await access(marker).then(
          () => true,
          () => false
        ),
      })
    );
  if (!resumed.success || resumed.sessionId !== result.sessionId) throw new Error('Conversation resume failed');
} finally {
  clearTimeout(stop);
  server.closeAllConnections();
  server.close();
  await rm(workdir, { recursive: true, force: true });
}
