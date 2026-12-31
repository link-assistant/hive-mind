/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { command as createCommand } from 'command-stream';
import { buildAntigravityInvocation, prepareAntigravityPlaywright, readAntigravityCapabilities, readAntigravityProgress, runAntigravitySession } from '../src/lib/agents/tools/antigravity.mjs';
import { getLiveInputCapability } from '../src/lib/agents/tools/runtime/live-input-capabilities.mjs';
import { validateRuntimeModelName } from '../src/models/index.mjs';
import { buildRouterToolServiceUrl, ROUTER_ROUTE_DIALECTS } from '../src/lib/router/routes.mjs';
import { buildRouterTaskEnv } from '../src/lib/router/isolation.mjs';
import { buildAntigravityPlanningInvocation, planTaskWithAntigravity } from '../src/lib/agents/antigravity/planning.mjs';
import { resolveFormalAiToolExecution } from '../src/lib/formal-ai/index.mjs';
import { inspectRouterTaskEnvironment } from '../src/lib/router/task-auth.mjs';
import { withGeolocationPolicy } from '../src/lib/prompts/geolocation-policy.mjs';
import { createInteractiveHandler, isInteractiveModeSupported } from '../src/lib/github/comments/interactive-mode.mjs';
import { buildDockerIsolationStartArgs, getDockerIsolationAuthMounts } from '../src/lib/docker/isolation/index.mjs';
import { buildOrganizationInvocation, parseOrganizationClassifierOutput, runOrganizationClassifier } from '../src/lib/organize/ai.mjs';
import { getCachedAntigravityLimits } from '../src/lib/limits/index.mjs';
import { captureLimitsSnapshot, formatLimitsDeltaBlock, formatLimitsSnapshotBlock } from '../src/lib/telegram/show-limits.mjs';
import { mockModelsDev } from '../experiments/issue-4278/models-dev.mjs';

beforeEach(t => {
  mockModelsDev(t);
});

const fixture = fileURLToPath(new URL('../experiments/issue-4243/fake-agy.mjs', import.meta.url));
const help = '--dangerously-skip-permissions\n --effort\n --settings\n --print\n --conversation\n --add-dir\n --output-format text, json, stream-json';
const detect = async text => readAntigravityCapabilities('agy', { run: async () => ({ stderr: text }) });
const run = async ({ capability, argv = { model: 'gemini-fixture' }, prompt = 'fix "this"\n`literal` $HOME; 🧪', scenario = 'success', handler, observeProgress, cwd = process.cwd(), env = { ...process.env, HIVE_MIND_USE_ROUTER: '0' } } = {}) => {
  const invocation = buildAntigravityInvocation({ capability: capability ?? (await detect(`${help}\n --input-format`)), argv, prompt });
  const result = await runAntigravitySession({
    command: process.execPath,
    invocation,
    cwd,
    env,
    handler,
    argv,
    observeProgress,
    createCommand: (binary, args, options) => createCommand(binary, [fixture, '--fixture', scenario, ...args], options),
  });
  return { invocation, result, prompt };
};

test('a shared agent-commander restart preserves Antigravity quota and session evidence', { timeout: 10000, skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hive-agy-restart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'fake-agy.mjs');
  const resetAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const fake = `#!/usr/bin/env node
if (process.argv.includes('--help')) console.log(${JSON.stringify(`${help}\n --input-format`)});
else if (process.argv[2] === 'usage') console.log(${JSON.stringify(`Gemini Models\tWeekly Limit Remaining\t0%\t${resetAt}`)});
else {
  if (process.env.AGY_FIXTURE_SCENARIO) process.argv.push('--fixture', process.env.AGY_FIXTURE_SCENARIO);
  await import(${JSON.stringify(new URL('../experiments/issue-4243/fake-agy.mjs', import.meta.url).href)});
}
`;
  await writeFile(executable, fake, { mode: 0o700 });
  const restartModule = new URL('../src/lib/github/solve/restart-shared.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    globalThis.use = name => import(name.replace(/@[^/]+$/, ''));
    const { executeToolIteration } = await import(${JSON.stringify(restartModule)});
    const params = {
      argv: { tool: 'antigravity', model: 'auto', useAgentCommander: true, playwrightMcp: false },
      issueUrl: 'https://github.com/hive-fixture/example/issues/1',
      tempDir: ${JSON.stringify(directory)},
      feedbackLines: ['Use the native restart fixture.'],
    };
    const result = await executeToolIteration(params);
    assert.ok(result.success, result.errorInfo?.message);
    assert.equal(result.sessionId, 'fixture-session');
    delete process.env.GEMINI_API_KEY;
    process.env.AGY_FIXTURE_SCENARIO = 'quota-no-reset';
    const limited = await executeToolIteration(params);
    assert.equal(limited.limitReached, true);
    assert.equal(limited.sessionId, 'fixture-session');
    assert.equal(limited.limitResetTime, ${JSON.stringify(resetAt)});
  `;
  await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script], { env: { ...process.env, ANTIGRAVITY_PATH: executable, HIVE_MIND_USE_ROUTER: '0', HIVE_MIND_LOG_DIR: directory }, timeout: 8000 });
});

test('uses autonomous duplex JSON and preserves prompt bytes and conversation id', { timeout: 5000 }, async () => {
  const { invocation, result, prompt } = await run({ argv: { model: 'gemini-fixture', resume: 'existing-id', think: 'ultra' } });
  assert.deepEqual(invocation.args, ['--dangerously-skip-permissions', '--model', 'gemini-fixture', '--effort', 'max', '--conversation', 'existing-id', '--input-format', 'stream-json', '--output-format', 'stream-json']);
  assert.equal(result.success, true);
  assert.equal(result.resultSummary, prompt);
  assert.equal(result.sessionId, 'existing-id');
  assert.equal(result.resultModelUsage['gemini-fixture'].inputTokens, 2);
});

test('Antigravity routes structured and text quota failures into limit recovery', { timeout: 5000 }, async () => {
  const before = Date.now();
  const structured = await run({ scenario: 'quota' });
  const text = await run({ scenario: 'quota-text', capability: await detect('--dangerously-skip-permissions\n --print\n --output-format text') });
  assert.equal(structured.result.sessionId, 'fixture-session');
  assert.equal(text.result.sessionId, null);
  for (const { result } of [structured, text]) {
    assert.equal(result.success, false);
    assert.equal(result.limitReached, true);
    assert.match(result.errorInfo.message, /Individual quota reached/);
    assert.ok(Date.parse(result.limitResetTime) >= before + 11_157_000);
    assert.ok(Date.parse(result.limitResetTime) <= Date.now() + 11_157_000);
  }
});

test('serializes feedback turns and takes cumulative usage from the terminal result', { timeout: 5000 }, async () => {
  let writer;
  let turns = 0;
  const handler = {
    attachToolStdin(stream) {
      writer = stream;
      writer.write(JSON.stringify({ type: 'user', message: { content: 'first feedback' } }));
    },
    detachToolStdin() {
      writer = null;
    },
    markAiBusy() {
      turns++;
    },
    async markAiIdle() {
      if (turns === 1) writer.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'second feedback' }] } }));
    },
  };
  const { result } = await run({ handler });
  assert.equal(result.success, true);
  assert.equal(result.completedTurns, 3);
  assert.equal(result.resultSummary, 'second feedback');
  assert.equal(result.resultModelUsage['gemini-fixture'].inputTokens, 6);
  assert.equal(writer, null);
});

test('requires a completion marker from the native goal before sending queued feedback', { timeout: 5000 }, async () => {
  const argv = { model: 'gemini-fixture', nativeGoal: true };
  const completed = await run({ argv, scenario: 'goal-completed', prompt: 'Complete the work.' });
  assert.equal(JSON.parse(completed.invocation.input).message.content, '/goal Complete the work.');
  assert.equal(completed.result.success, true);
  assert.equal(completed.result.resultSummary, 'Goal fixture response');

  let writer;
  const handler = {
    markAiBusy() {},
    markAiIdle() {},
    attachToolStdin(stream) {
      writer = stream;
      writer.write(JSON.stringify({ type: 'user', message: { content: 'Follow up.' } }));
    },
    detachToolStdin() {},
  };
  const followed = await run({ argv, scenario: 'goal-completed', handler });
  assert.equal(followed.result.completedTurns, 2);
  assert.equal(followed.result.resultSummary, 'Follow up.');

  const cancelled = await run({ argv, scenario: 'goal-cancelled', handler });
  assert.equal(cancelled.result.success, false);
  assert.equal(cancelled.result.sentTurns, 1);
  assert.match(cancelled.result.errorInfo?.message, /goal was cancelled/);

  const incomplete = await run({ argv, scenario: 'goal-incomplete' });
  assert.equal(incomplete.result.success, false);
  assert.match(incomplete.result.errorInfo?.message, /without a goal completion marker/);
});

test('selects one-shot stream, JSON, or text before starting the process', { timeout: 5000 }, async () => {
  const choices = [
    [help, 'stream-json'],
    [help.replace(', stream-json', ''), 'json'],
    [help.replace(' --output-format text, json, stream-json', ''), 'text'],
  ];
  for (const [advertised, expected] of choices) {
    const { invocation, result, prompt } = await run({ capability: await detect(advertised) });
    assert.equal(invocation.format, expected);
    assert.equal(invocation.args.at(-1), `--print=${prompt}`);
    assert.equal(result.success, true);
    assert.equal(result.resultSummary, prompt);
  }
  assert.throws(() => buildAntigravityInvocation({ capability: { format: 'text' }, argv: {}, prompt: 'test' }), /autonomous headless/);
});

test('rejects empty and failed turns even with an exit status of zero', { timeout: 5000 }, async () => {
  const empty = await run({ scenario: 'empty' });
  assert.equal(empty.result.success, false);
  assert.match(empty.result.errorInfo.message, /without completing/);
  const failure = await run({ scenario: 'error' });
  assert.equal(failure.result.success, false);
  assert.equal(failure.result.errorInfo.message, 'authentication required');
});

test('collects native tool and subagent progress', { timeout: 5000 }, async () => {
  const { result } = await run({ scenario: 'progress' });
  assert.equal(result.success, true);
  assert.equal(result.toolUseCount, 2);
  assert.deepEqual(result.subAgentCalls, [{ type: 'research', description: 'explore', sessionId: 'delegate-id' }]);
});

test('posts completed Antigravity replies and tool results through the interactive PR handler', { timeout: 5000 }, async t => {
  let time = Date.now();
  t.mock.method(Date, 'now', () => (time += 6000));
  const comments = [];
  const interactive = createInteractiveHandler({
    owner: 'fixture',
    repo: 'repo',
    prNumber: 1,
    log: async () => {},
    imageUploadEnabled: false,
    execFile: async (_command, args, options) => {
      assert.equal(args[1], 'repos/fixture/repo/issues/1/comments');
      comments.push(JSON.parse(options.input).body);
      return { stdout: JSON.stringify({ id: comments.length, body: comments.at(-1) }) };
    },
  });
  assert.equal(isInteractiveModeSupported('antigravity'), true);
  const { result } = await run({ scenario: 'progress', observeProgress: interactive.processAntigravityEvent });
  assert.equal(result.success, true);
  assert.equal(comments.length, 4);
  assert.match(comments[0], /Antigravity CLI.*fixture-session/s);
  assert.match(comments[1], /read_file.*Example documentation/s);
  assert.match(comments[2], /call_mcp_tool.*Failed.*Fixture permission denied/s);
  assert.match(comments[3], /^Reviewing the project\./m);
});

test('reads structured progress from successful writes to the task-scoped file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hive-agy-progress-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'todos-1.json');
  const secondPath = join(directory, 'todos-2.json');
  const event = ({ Path = path, state = 'DONE', error, Append = false } = {}) => ({
    event: 'step_update',
    step_update: { state, tool_info: { name: 'write_file', parameters: { Path, Append }, error } },
  });
  await writeFile(path, JSON.stringify([{ status: 'completed', content: 'Review\n<details>' }]));
  await writeFile(secondPath, JSON.stringify([{ status: 'pending', content: 'Run checks' }]));
  assert.deepEqual(await readAntigravityProgress(event(), directory), [{ status: 'completed', content: 'Review &lt;details&gt;' }]);
  assert.deepEqual(await readAntigravityProgress(event({ Path: secondPath }), directory), [{ status: 'pending', content: 'Run checks' }]);
  assert.equal(await readAntigravityProgress(event({ Path: join(directory, 'other.json') }), directory), null);
  assert.equal(await readAntigravityProgress(event({ state: 'ACTIVE' }), directory), null);
  assert.equal(await readAntigravityProgress(event({ error: { message: 'denied' } }), directory), null);
  assert.equal(await readAntigravityProgress(event({ Append: true }), directory), null);
  for (const invalid of ['[{"status":"unknown","content":"task"}]', 'invalid', ' '.repeat(16_001)]) {
    await writeFile(path, invalid);
    assert.equal(await readAntigravityProgress(event(), directory), null);
  }
});

test('reads the native step list and keeps failed or skipped steps visible', async () => {
  const steps = [
    { status: 'done', title: 'Review requirements' },
    { status: 'in_progress', title: 'Verify <details>' },
    { status: 'failed', title: 'Run checks' },
    { status: 'skipped', title: 'Publish changes' },
  ];
  const event = (state, parameters) => ({ event: 'step_update', step_update: { state, tool_info: { name: 'update_steps', parameters } } });
  assert.deepEqual(await readAntigravityProgress(event('DONE', { steps })), [
    { status: 'completed', content: 'Review requirements' },
    { status: 'in_progress', content: 'Verify &lt;details&gt;' },
    { status: 'pending', content: 'Run checks (failed)' },
    { status: 'pending', content: 'Publish changes (skipped)' },
  ]);
  assert.equal(await readAntigravityProgress(event('ACTIVE', { steps })), null);
  assert.equal(await readAntigravityProgress(event('DONE', { steps: [{ status: 'done' }] })), null);
  assert.equal(await readAntigravityProgress(event('DONE', { steps: Array(13).fill(steps[0]) })), null);
});

test('exposes native models, same-process input, and Gemini router protocol', async () => {
  assert.deepEqual(await validateRuntimeModelName('custom-model/high', 'antigravity', { availableModels: null }), { valid: true, mappedModel: 'custom-model/high', has1mSuffix: false, source: 'provider' });
  assert.equal(getLiveInputCapability('antigravity').mode, 'stream');
  const route = { baseUrl: 'http://router.test', tool: 'antigravity' };
  const { canonical, legacy } = ROUTER_ROUTE_DIALECTS;
  const expected = 'http://router.test/api/services/gemini';
  assert.equal(buildRouterToolServiceUrl({ ...route, dialect: canonical }), expected);
  assert.equal(buildRouterToolServiceUrl({ ...route, dialect: legacy }), null);
  const env = buildRouterTaskEnv({ ...route, dialect: canonical, token: 'test-router-token' });
  assert.equal(env.GOOGLE_GEMINI_BASE_URL, expected);
  assert.ok(env.GEMINI_API_KEY === 'test-router-token');
});

test('preserves the Router policy error and identifies the required token authorization', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'hive-agy-router-test-'));
  try {
    const taskEnv = buildRouterTaskEnv({ tool: 'antigravity', baseUrl: 'http://router.test', token: 'test-router-token', dialect: ROUTER_ROUTE_DIALECTS.canonical, githubMode: 'off' });
    const { result } = await run({ cwd, env: { HOME: cwd, ...taskEnv }, scenario: 'router-policy' });
    assert.equal(result.success, false);
    assert.match(result.errorInfo.message, /Error 403.*no managed-client binding.*scoped token authorized/);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});

test('routed Antigravity rejects alternate Google authentication modes', () => {
  const tool = 'antigravity';
  const env = buildRouterTaskEnv({ tool, baseUrl: 'http://router.test', token: 'test-router-token', dialect: ROUTER_ROUTE_DIALECTS.canonical, githubMode: 'off' });
  assert.deepEqual(inspectRouterTaskEnvironment({ tool, env: { ...env, AGY_ADC_AUTH: 'false' } }), []);
  assert.match(inspectRouterTaskEnvironment({ tool, env: { ...env, AGY_ADC_AUTH: 'true' } })[0]?.reason ?? '', /alternate Google credential/);
  assert.match(inspectRouterTaskEnvironment({ tool, env: { ...env, GOOGLE_APPLICATION_CREDENTIALS: '/fixture/credentials.json' } })[0]?.reason ?? '', /alternate Google credential/);
});

test('routed Antigravity planning uses the task key even when the host enables Google ADC', { timeout: 5000, skip: process.platform === 'win32' }, async t => {
  const previousUse = globalThis.use;
  globalThis.use = async () => ({ command: createCommand });
  t.after(() => {
    if (previousUse === undefined) delete globalThis.use;
    else globalThis.use = previousUse;
  });
  const directory = await mkdtemp(join(tmpdir(), 'hive-agy-plan-router-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'fake-agy.mjs');
  await writeFile(
    executable,
    `#!/usr/bin/env node
    import assert from 'node:assert/strict';
    assert.equal(process.env.AGY_ADC_AUTH, undefined);
    assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
    assert.equal(process.env.GEMINI_API_KEY, 'test-router-token');
    assert.equal(process.env.GOOGLE_GEMINI_BASE_URL, 'http://router.test/api/services/gemini');
    await import(${JSON.stringify(new URL('../experiments/issue-4243/fake-agy.mjs', import.meta.url).href)});
  `,
    { mode: 0o700 }
  );
  const baseEnv = { ...process.env, ANTIGRAVITY_PATH: executable, HOME: directory, HIVE_MIND_ROUTER_URL: 'http://router.test', HIVE_MIND_ROUTER_ROUTES: 'canonical', HIVE_MIND_ROUTER_TOKEN: 'test-router-token', GEMINI_API_KEY: 'test-host-key', AGY_ADC_AUTH: 'true', GOOGLE_APPLICATION_CREDENTIALS: '/fixture/credentials.json' };
  assert.equal(await planTaskWithAntigravity({ argv: { useRouter: true }, model: 'auto', prompt: 'fixture plan', systemPrompt: 'Read only', baseEnv }), 'fixture plan');
  assert.equal(baseEnv.AGY_ADC_AUTH, 'true');
});

test('Formal AI Antigravity dispatch overrides ambient Google authentication', async () => {
  const baseEnv = { AGY_ADC_AUTH: 'true', GOOGLE_APPLICATION_CREDENTIALS: '/fixture/credentials.json' };
  const providerEnv = { GEMINI_API_KEY: 'test-formal-key', GOOGLE_GEMINI_BASE_URL: 'http://formal.test' };
  const invocation = await resolveFormalAiToolExecution({
    tool: 'antigravity',
    model: 'formal-ai',
    toolPath: 'agy',
    env: baseEnv,
    deps: {
      prepareRuntimeImpl: async ({ tool }) => {
        assert.equal(tool, 'gemini');
        return { baseUrl: 'http://formal.test', env: providerEnv };
      },
    },
  });
  assert.deepEqual({ ...baseEnv, ...invocation.env }, { ...providerEnv, AGY_ADC_AUTH: 'false', GOOGLE_APPLICATION_CREDENTIALS: '' });
  assert.equal(baseEnv.AGY_ADC_AUTH, 'true');
  assert.equal(Object.keys(providerEnv).length, 2);
});

test('the Docker launch forwards API credentials by name and scopes native state to one tool', async () => {
  const homeDir = '/hive-fixture';
  const options = { tool: 'antigravity', homeDir, env: { GEMINI_API_KEY: 'test-secret', GOOGLE_GEMINI_BASE_URL: 'https://gemini.test' }, existsSync: () => true };
  const launch = await buildDockerIsolationStartArgs('solve', ['--tool', 'antigravity'], options);
  assert.ok(launch.includes('GEMINI_API_KEY'));
  assert.ok(launch.includes('GOOGLE_GEMINI_BASE_URL'));
  assert.ok(!launch.join(' ').includes('test-secret'));
  const mounts = await getDockerIsolationAuthMounts(options);
  assert.ok(mounts.some(({ source }) => source === join(homeDir, '.gemini', 'antigravity-cli', 'conversations')));
  assert.ok(!mounts.some(({ source }) => source === join(homeDir, '.gemini')));
  const routed = await getDockerIsolationAuthMounts({ ...options, useRouter: true });
  assert.ok(!routed.some(({ source }) => source.startsWith(join(homeDir, '.gemini'))));
});

test('configures managed Playwright for one workspace and preserves existing denies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hive-agy-test-'));
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = root;
    const executable = join(root, 'playwright-mcp');
    await writeFile(executable, '', { mode: 0o700 });
    const makeWorkspace = () => mkdtemp(join(root, 'playwright-'));
    const settings = {};
    const capability = await detect(help);
    let workspace;
    await mkdir(join(root, '.gemini', 'config'), { recursive: true });
    await writeFile(join(root, '.gemini', 'config', 'mcp_config.json'), '');
    await prepareAntigravityPlaywright({ capability, cwd: root, home: root, argv: {}, settings, makeWorkspace: async () => (workspace = await makeWorkspace()) });
    const config = JSON.parse(await readFile(join(workspace, '.agents', 'mcp_config.json'), 'utf8'));
    assert.equal(config.mcpServers.playwright.command, 'playwright-mcp');
    assert.ok(config.mcpServers.playwright.args.includes('--headless'));
    await rm(executable);
    await prepareAntigravityPlaywright({ capability, cwd: root, home: root, argv: {}, settings, makeWorkspace: async () => (workspace = await makeWorkspace()) });
    const { command, args } = JSON.parse(await readFile(join(workspace, '.agents', 'mcp_config.json'), 'utf8')).mcpServers.playwright;
    assert.equal(command, 'npx');
    assert.deepEqual(args.slice(0, 3), ['--offline', '--no-install', '@playwright/mcp']);
    await mkdir(join(root, '.agents'));
    await writeFile(join(root, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { 'pw-custom': { command: 'npx', args: ['@playwright/mcp'] } } }));
    settings.permissions = { deny: ['command(example)'] };
    await prepareAntigravityPlaywright({ capability, cwd: root, home: root, argv: { playwrightMcp: false }, settings, makeWorkspace: () => assert.fail('disabled Playwright cannot allocate a workspace') });
    assert.deepEqual(settings.permissions.deny, ['command(example)', 'mcp(pw-custom/*)']);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(root, { force: true, recursive: true });
  }
});

test('planning uses native JSON without automatic permission approval', () => {
  const plan = buildAntigravityPlanningInvocation({ env: { GEMINI_API_KEY: 'test-secret' }, userPrompt: 'task', model: 'auto' });
  assert.equal(plan.input, JSON.stringify({ event: 'user', message: { content: 'task' } }) + '\n');
  assert.ok(plan.args.includes('--disable-slash-commands'));
  assert.ok(!plan.args.includes('--dangerously-skip-permissions'));
  const settings = JSON.parse(plan.args[plan.args.indexOf('--settings') + 1]);
  assert.equal(settings.modelProvider, 'gemini');
  assert.equal(settings.toolPermission, 'strict');
  assert.ok(settings.permissions.deny.includes('command(*)'));
  assert.ok(!plan.args.join(' ').includes('test-secret'));
  const formalPlan = buildAntigravityPlanningInvocation({ env: {}, userPrompt: 'task', model: 'Formal-AI' });
  assert.equal(formalPlan.args.at(-1), 'formal-ai');
  assert.equal(JSON.parse(formalPlan.args[formalPlan.args.indexOf('--settings') + 1]).customModelsConfig.customModels['formal-ai'].modelName, 'formal-ai');
  const organize = buildOrganizationInvocation({ tool: 'antigravity', model: 'auto', systemPrompt: 'plan', userPrompt: 'issues', tempDir: '/tmp/agy-planner', baseEnv: { GH_TOKEN: 'test-secret' } });
  assert.ok(organize.args.includes('--json-schema'));
  assert.equal(organize.env.GH_TOKEN, undefined);
  assert.deepEqual(parseOrganizationClassifierOutput('{"event":"init"}\n{"event":"result","result":{"status":"SUCCESS","response":"{\\"issues\\":[]}"}}\n'), { issues: [] });
});

test('organization classification requires a successful native terminal event', async () => {
  const input = { tool: 'antigravity', model: 'auto', prompts: { system: 'plan', user: 'issues' } };
  const success = { event: 'result', result: { status: 'SUCCESS', response: '{"issues":[]}' } };
  const run = async (_command, _args, options) => {
    assert.equal(await readFile(join(options.cwd, 'AGENTS.md'), 'utf8'), withGeolocationPolicy('plan'));
    assert.equal(JSON.parse(options.input).message.content, 'issues');
    return { code: 0, stdout: JSON.stringify(success) };
  };
  assert.deepEqual(await runOrganizationClassifier({ ...input, run }), { issues: [] });
  await assert.rejects(runOrganizationClassifier({ ...input, run: async () => ({ code: 0, stdout: JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'authentication required' } }) }) }), /authentication required/);
});

test('planning and execution build distinct native permission modes', async () => {
  const capability = await detect(`${help}\n --input-format`);
  const argv = { model: 'gemini-fixture' };
  const plan = buildAntigravityInvocation({ capability, argv, prompt: 'plan', planning: true });
  const worker = buildAntigravityInvocation({ capability, argv, prompt: 'execute' });
  assert.deepEqual(plan.args.slice(0, 2), ['--mode', 'plan']);
  assert.ok(!plan.args.includes('--dangerously-skip-permissions'));
  assert.equal(worker.args[0], '--dangerously-skip-permissions');
});

test('quota snapshots use the Antigravity account authority', async () => {
  const fetch = () =>
    getCachedAntigravityLimits(false, {
      env: { HOME: '/hive-fixture/usage' },
      run: async (command, args) => {
        assert.equal(command, 'agy');
        assert.deepEqual(args, ['usage', '--output-format', 'text']);
        return { stdout: 'Gemini Models\tWeekly Limit Remaining\t24%\t2026-12-14T12:19:51Z\nGemini Models\tFive Hour Limit Remaining\t95%\t2026-12-11T07:46:03Z\nFlash Models\tFive Hour Limit Remaining\t100%\t2026-12-11T07:46:03Z\n' };
      },
    });
  const snapshot = await captureLimitsSnapshot({ tool: 'antigravity', limitsLib: { getCachedAntigravityLimits: fetch } });
  assert.deepEqual(
    snapshot.usage.groups.map(({ name, windows }) => [name, windows.map(({ windowSeconds, percentage, resetsAt }) => [windowSeconds, percentage, resetsAt])]),
    [
      [
        'Gemini Models',
        [
          [18000, 5, '2026-12-11T07:46:03Z'],
          [604800, 76, '2026-12-14T12:19:51Z'],
        ],
      ],
      ['Flash Models', [[18000, 0, '2026-12-11T07:46:03Z']]],
    ]
  );
  snapshot.capturedAt = '2026-12-11T03:46:03Z';
  const block = formatLimitsSnapshotBlock(snapshot, { locale: 'en' });
  assert.match(block, /Gemini Models\n5 hour session\n[▓░]+ 20% passed\n[▓░│]+ 5% used\nResets in 4h 0m \(Dec 11, 7:46am UTC\)/);
  assert.match(block, /Current week\n[▓░]+ 52% passed\n[▓░│]+ 76% used/);
  assert.match(block, /Flash Models\n5 hour session\n[▓░]+ 20% passed\n[▓░│]+ 0% used/);
  assert.match(formatLimitsSnapshotBlock(snapshot, { locale: 'ru' }), /Сброс через .*UTC\)/);
  const legacy = { ...snapshot, usage: { report: 'Gemini Models\tFive Hour Limit Remaining\t95%\t2026-12-11T07:46:03Z' } };
  assert.match(formatLimitsSnapshotBlock(legacy, { locale: 'en' }), /5% used\nResets in 4h 0m/);
  const end = { ...snapshot, capturedAt: '2026-12-11T04:46:03Z' };
  assert.match(formatLimitsDeltaBlock(snapshot, end, { locale: 'en' }), /Start \(Antigravity\)[\s\S]*20% passed[\s\S]*End \(Antigravity\)[\s\S]*40% passed/);
  const apiKey = await getCachedAntigravityLimits(false, { env: { GEMINI_API_KEY: 'test-secret' }, run: () => assert.fail('API key mode has no account quota') });
  assert.match(apiKey.error, /Google AI Studio/);
});
