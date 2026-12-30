/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { codexStatePaths, linkCodexTaskAuth, prepareCodexOperatorAuth } from '../src/codex-state/shared.mjs';
import { CODEX_DOCKER_AUTH_HOME, codexAuthDockerProjection } from '../src/lib/agents/codex/auth-docker.mjs';
import { dockerCodexExecutionHome } from '../src/lib/agents/codex/task-scope.mjs';
import { CLAUDE_AUTHORITY_NAME, CLAUDE_AUTHORITY_PARENT_NAME } from '../src/lib/agents/claude/auth/authority.mjs';
import { claudeAuthDockerProjection } from '../src/lib/agents/claude/auth/docker.mjs';
import { geminiStorageDockerProjection } from '../src/lib/agents/gemini/auth-docker.mjs';
import { planToolProviderProjection, readConfiguredProviderModel } from '../src/lib/agents/tools/runtime/provider-projection.mjs';
import { buildOpenCodePrivateConfig, configureOpenCodeTask } from '../src/lib/agents/opencode/task-config.mjs';
import { inspectRouterTaskEnvironment } from '../src/lib/router/task-auth.mjs';
import { validateRuntimeModelName } from '../src/models/index.mjs';
import { parseArguments } from '../src/lib/cli/solve/config.mjs';
import { DockerMountBackingError, mapDockerMountSources } from '../src/lib/docker/mount-namespace.mjs';
import { prepareDockerIsolationHostPaths } from '../src/lib/docker/isolation/mounts.mjs';
import { buildDockerIsolationStartArgs, shouldRunPrivilegedDockerIsolation } from '../src/lib/docker/isolation/index.mjs';
import { acquireRouterSidecar } from '../src/lib/router/sidecar.mjs';
import { AUDITABLE_TOOLS, auditAgentConfig, repairAgentConfig, runAgentConfigAudit } from '../src/lib/agents/config/audit.mjs';
import { REQUIRED_DOOD_MOUNT_RELATIVE_PATHS, verifyCodexAuthLink, verifyDoodMountBacking } from '../src/verify-agent-runtime.mjs';

async function makeTempDir(t, prefix = 'hive-4271-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('solve preserves the selected Codex provider model for the Telegram command without --model', async t => {
  const home = await makeTempDir(t);
  const model = 'gateway/gpt-5.6-luna';
  await fs.writeFile(path.join(home, 'config.toml'), `model = "${model}"\nmodel_provider = "gateway"\n[model_providers.gateway]\nenv_key = "ROUTER_CODEX_TOKEN"\n`);
  t.mock.method(os, 'homedir', () => home);
  const oldCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldCodexHome;
  });
  const parse = (...args) => parseArguments(undefined, () => ['https://github.com/example/project/issues/1', '--tool', 'codex', '--think', 'xhigh', ...args]);
  const argv = await parse();
  assert.equal(argv.model, model);
  assert.equal(argv.think, 'xhigh');
  assert.equal(argv.fallbackModel, undefined);
  const plan = await planToolProviderProjection({ tool: 'codex', homeDir: home, env: { CODEX_HOME: home, ROUTER_CODEX_TOKEN: 'synthetic' } });
  assert.match(plan.copies[0].content, /model = "gateway\/gpt-5.6-luna"/u);
  assert.deepEqual(plan.envNames, ['ROUTER_CODEX_TOKEN']);
  const validation = await validateRuntimeModelName(argv.model, 'codex', { configuredModel: argv._configuredProviderModel, availableModels: ['gpt-6.2-sol'] });
  assert.equal(validation.mappedModel, model);
  assert.equal(validation.source, 'operator-config');
  assert.equal((await validateRuntimeModelName(model, 'codex', { deferCodexAvailability: true })).source, 'operator-config');
  assert.equal((await parse('--model', 'gpt-6.2-sol')).model, 'gpt-6.2-sol');
  assert.equal((await parse('--use-router')).model, 'default');
  assert.equal((await validateRuntimeModelName(model, 'codex', { useRouter: true, configuredModel: model, availableModels: ['gpt-6.2-sol'], loadCatalogue: false })).valid, false);
});

test('OpenCode reports an inline auth override before a task can replace shared credentials', async t => {
  const home = await makeTempDir(t);
  const options = { tool: 'opencode', homeDir: home, env: { OPENCODE_AUTH_CONTENT: '{"openai":{"type":"api","key":"synthetic"}}' } };
  await assert.rejects(planToolProviderProjection(options), /OPENCODE_AUTH_CONTENT can replace shared OpenCode credentials/u);
  assert.deepEqual(await planToolProviderProjection({ ...options, useRouter: true }), { env: {}, envNames: [], copies: [] });
});

test('routed OpenCode pins its model and token reference and refuses another credential database', () => {
  const env = {
    HIVE_MIND_ROUTER_URL: 'https://router.example',
    HIVE_MIND_ROUTER_ROUTES: 'legacy',
    HIVE_MIND_ROUTER_TOKEN: 'synthetic-router-token',
    OPENAI_BASE_URL: 'https://router.example/v1',
    OPENAI_API_KEY: 'synthetic-router-token',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { upstream: { settings: { baseURL: 'https://other.example' } } }, mcp: { playwright: { enabled: false } } }),
  };
  assert.deepEqual(inspectRouterTaskEnvironment({ tool: 'opencode', env }), []);
  const selection = configureOpenCodeTask({ env, model: 'formalai/formal-ai', routed: true, native: true });
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.model, selection);
  assert.equal(config.small_model, selection);
  assert.equal(config.provider[config.enabled_providers[0]].models['task-model'].id, 'formal-ai');
  assert.deepEqual(config.provider[config.enabled_providers[0]].options, { baseURL: env.OPENAI_BASE_URL, apiKey: '{env:OPENAI_API_KEY}' });
  assert.deepEqual(config.mcp, { playwright: { enabled: false } });
  assert.equal(config.automations, false);
  assert.doesNotMatch(env.OPENCODE_CONFIG_CONTENT, /synthetic-router-token|other\.example/u);
  const [violation] = inspectRouterTaskEnvironment({ tool: 'opencode', env: { ...env, OPENCODE_DB: '/tmp/other.db' } });
  assert.match(violation.reason, /alternate OpenCode credential database/u);
});

test('Gemini projects operator OAuth when only history uses selected native storage', { skip: process.platform !== 'linux' }, async t => {
  const homeDir = await makeTempDir(t);
  const config = path.join(homeDir, '.gemini');
  const history = path.join(homeDir, 'native-history');
  const auth = path.join(homeDir, 'native-auth');
  for (const dir of [config, history, auth]) await fs.mkdir(dir, { mode: 0o700 });
  const credentials = JSON.stringify({ access_token: 'synthetic', refresh_token: 'synthetic-refresh', token_type: 'Bearer', expiry_date: 4102444800000 });
  await fs.writeFile(path.join(config, 'oauth_creds.json'), credentials, { mode: 0o600 });
  await fs.writeFile(path.join(config, 'installation_id'), 'synthetic-installation');
  const options = { tool: 'gemini', homeDir, env: { GEMINI_HISTORY_HOME: history } };
  const historyProjection = await geminiStorageDockerProjection(options);
  const historyPlan = await planToolProviderProjection({ ...options, nativeAuth: historyProjection });
  assert.equal(historyPlan.copies.find(copy => copy.target.endsWith('/oauth_creds.json'))?.content, credentials);

  await fs.rename(path.join(config, 'oauth_creds.json'), path.join(auth, 'oauth_creds.json'));
  const selected = { ...options, env: { ...options.env, GEMINI_AUTH_HOME: auth } };
  const authProjection = await geminiStorageDockerProjection(selected);
  const authPlan = await planToolProviderProjection({ ...selected, nativeAuth: authProjection });
  assert.deepEqual(authPlan.copies, [{ target: '/home/box/.gemini/installation_id', content: 'synthetic-installation' }]);
});

test('Qwen forwards configured provider env keys while removing global context loading', async t => {
  const home = await makeTempDir(t);
  const dir = path.join(home, '.qwen');
  await fs.mkdir(dir);
  const settings = {
    model: { name: 'provider-model' },
    modelProviders: {
      alternative: [
        { id: 'provider-model', envKey: 'qwenProviderKey' },
        { id: 'ignored', envKey: 'NODE_OPTIONS' },
      ],
    },
    context: { fileName: 'CUSTOM.md', includeDirectories: ['/tmp/example'], loadFromIncludeDirectories: true },
  };
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(settings));
  await fs.writeFile(path.join(dir, '.env'), 'qwenProviderKey=from-file\n');
  const env = { qwenProviderKey: 'from-environment', NODE_OPTIONS: 'unsafe' };
  const plan = await planToolProviderProjection({ tool: 'qwen', homeDir: home, env });
  assert.deepEqual(plan.env, { qwenProviderKey: 'from-environment' });
  const projected = JSON.parse(plan.copies[0].content);
  assert.deepEqual(projected.modelProviders, settings.modelProviders);
  assert.deepEqual(projected.context, {});
  assert.equal(await readConfiguredProviderModel('qwen', { homeDir: home, env }), 'provider-model');
  assert.deepEqual(
    auditAgentConfig({ tool: 'qwen', homeDir: home }).findings.map(finding => finding.name),
    ['context.fileName', 'context.includeDirectories', 'context.loadFromIncludeDirectories']
  );
});

test('OpenCode and Agent copy only referenced provider files and strip global agents and commands', async t => {
  const home = await makeTempDir(t);
  for (const [tool, app] of [
    ['opencode', 'opencode'],
    ['agent', 'link-assistant-agent'],
  ]) {
    const dir = path.join(home, '.config', app);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'api-key'), 'synthetic-credential\n', { mode: 0o600 });
    const provider = { gateway: { env: ['CUSTOM_TOKEN'], options: { apiKey: '{file:api-key}' } } };
    await fs.writeFile(path.join(dir, 'opencode.json'), JSON.stringify({ model: 'gateway/custom', provider, agent: { custom: {} }, command: { alternate: {} } }));
    const vertexFile = path.join(home, 'vertex.json');
    await fs.writeFile(vertexFile, '{"type":"authorized_user"}', { mode: 0o600 });
    const env = { CUSTOM_TOKEN: 'synthetic-env-credential', FIREWORKS_API_KEY: 'synthetic-fireworks-key', GOOGLE_APPLICATION_CREDENTIALS: vertexFile, UNRELATED_SECRET: 'do-not-project' };
    const plan = await planToolProviderProjection({ tool, homeDir: home, env });
    const [credential, config, vertex] = plan.copies;
    assert.deepEqual(plan.env, { CUSTOM_TOKEN: env.CUSTOM_TOKEN, FIREWORKS_API_KEY: env.FIREWORKS_API_KEY, GOOGLE_APPLICATION_CREDENTIALS: vertex.target });
    assert.equal(JSON.parse(vertex.content).type, 'authorized_user');
    assert.equal(credential.content, 'synthetic-credential\n');
    assert.match(credential.target, /\/hive-provider-files\/0$/u);
    assert.equal(JSON.parse(config.content).provider.gateway.options.apiKey, `{file:${credential.target}}`);
    assert.equal(JSON.parse(config.content).agent, undefined);
    assert.equal(JSON.parse(config.content).command, undefined);
    assert.equal(await readConfiguredProviderModel(tool, { homeDir: home, env }), 'gateway/custom');
    assert.deepEqual(
      auditAgentConfig({ tool, homeDir: home }).findings.map(finding => finding.name),
      ['agent', 'command']
    );
    await fs.unlink(path.join(dir, 'api-key'));
    await assert.rejects(planToolProviderProjection({ tool, homeDir: home, env }), /provider credential file could not be projected/u);
  }
});

test('OpenCode 2 projects the selected native providers and legacy settings without global capabilities', async t => {
  const home = await makeTempDir(t);
  const dir = path.join(home, 'operator-config');
  await fs.mkdir(dir);
  const config = {
    model: { providerID: 'gateway', model: 'custom', variant: 'high' },
    providers: { gateway: { env: ['PRIVATE_TOKEN', 'OPENCODE_DB'], settings: { apiKey: '{file:key}' }, headers: { 'x-example': '{env:HEADER_TOKEN}' } } },
    automations: true,
    agents: { custom: {} },
    commands: { alternate: {} },
    references: { docs: {} },
  };
  await fs.writeFile(path.join(dir, 'key'), 'synthetic-key\n');
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ providers: { gateway: { settings: { baseURL: 'https://gateway.invalid/v1' } } } }));
  await fs.writeFile(path.join(dir, 'opencode.json'), JSON.stringify(config));
  const env = { HIVE_MIND_OPENCODE_VERSION: '2.5.1', OPENCODE_CONFIG_DIR: dir, PRIVATE_TOKEN: 'synthetic-token', HEADER_TOKEN: 'synthetic-header', OPENCODE_DB: 'do-not-project' };
  const plan = await planToolProviderProjection({ tool: 'opencode', homeDir: home, env });
  const [credential, settings] = plan.copies;
  assert.equal(credential.content, 'synthetic-key\n');
  assert.match(settings.target, /hive-provider-config\/opencode\.json$/u);
  const projected = JSON.parse(settings.content);
  assert.deepEqual(projected.providers.gateway.settings, { baseURL: 'https://gateway.invalid/v1', apiKey: `{file:${credential.target}}` });
  assert.deepEqual(projected.model, config.model);
  for (const key of ['automations', 'agents', 'commands', 'references']) assert.equal(projected[key], undefined);
  assert.deepEqual(plan.envNames.toSorted(), ['HEADER_TOKEN', 'OPENCODE_CONFIG_DIR', 'PRIVATE_TOKEN']);
  assert.equal(await readConfiguredProviderModel('opencode', { homeDir: home, env }), 'gateway/custom#high');
  assert.deepEqual(JSON.parse(buildOpenCodePrivateConfig(JSON.stringify(config))), { ...config, automations: false, update: 'disable' });
  assert.deepEqual(
    auditAgentConfig({ tool: 'opencode', homeDir: home, env })
      .findings.map(finding => finding.name)
      .sort(),
    ['agents', 'automations', 'commands', 'references']
  );
});

test('OpenCode tasks keep legacy provider settings when launched by a 1.x root CLI', async t => {
  const home = await makeTempDir(t);
  const dir = path.join(home, '.config', 'opencode');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ provider: { gateway: { options: { baseURL: 'https://legacy.invalid/v1', apiKey: '{env:GATEWAY_KEY}' } } } }));
  await fs.writeFile(path.join(dir, 'opencode.json'), JSON.stringify({ model: 'gateway/custom', provider: { gateway: { options: { baseURL: 'https://active.invalid/v1' } } } }));
  const env = { HIVE_MIND_OPENCODE_VERSION: '1.19.6', GATEWAY_KEY: 'synthetic-key' };
  const plan = await planToolProviderProjection({ tool: 'opencode', homeDir: home, env });
  const projected = JSON.parse(plan.copies.find(copy => copy.target.endsWith('/opencode.json')).content);
  assert.equal(projected.model, 'gateway/custom');
  assert.deepEqual(projected.provider.gateway.options, { baseURL: 'https://active.invalid/v1', apiKey: '{env:GATEWAY_KEY}' });
  assert.deepEqual(plan.envNames, ['GATEWAY_KEY']);
});

test('Codex state paths live directly inside ~/.codex and symlinks are relative', async t => {
  const home = await makeTempDir(t);
  const paths = codexStatePaths(home);
  assert.equal(paths.auth, path.join(home, '.codex', '.hive-mind-auth'));
  assert.equal(paths.sqlite, path.join(home, '.codex', '.hive-mind-sqlite'));
  assert.equal(paths.audit, path.join(home, '.codex', '.hive-mind-audit'));
  assert.equal(dockerCodexExecutionHome(home), path.join(home, '.codex', '.hive-mind-execution'));

  const codexHome = path.join(home, '.codex');
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  await fs.chmod(codexHome, 0o700);
  await fs.writeFile(path.join(codexHome, 'auth.json'), '{"token":"abc"}', { mode: 0o600 });

  await prepareCodexOperatorAuth(codexHome, paths.auth);
  const authLink = await fs.readlink(path.join(codexHome, 'auth.json'));
  assert.equal(path.isAbsolute(authLink), false);
  assert.equal(authLink, path.join('.hive-mind-auth', 'auth.json'));
  assert.equal(await fs.readFile(path.join(codexHome, 'auth.json'), 'utf8'), '{"token":"abc"}');

  // Reserved authority inside ~/.codex must pass overlap checks.
  const dedicatedHome = await makeTempDir(t, 'codex-dedicated-');
  const dedicatedCodex = path.join(dedicatedHome, '.codex');
  const dedicatedAuth = codexStatePaths(dedicatedHome).auth;
  await fs.mkdir(dedicatedAuth, { recursive: true, mode: 0o700 });
  await fs.chmod(dedicatedHome, 0o700);
  await fs.chmod(dedicatedCodex, 0o700);
  await fs.chmod(dedicatedAuth, 0o700);
  await fs.writeFile(path.join(dedicatedAuth, 'auth.json'), '{"token":"abc"}', { mode: 0o600 });
  const projection = await codexAuthDockerProjection({ tool: 'codex', env: { CODEX_AUTH_HOME: dedicatedAuth }, homeDir: dedicatedHome });
  assert.equal(projection.mount.target, CODEX_DOCKER_AUTH_HOME);
});

test('prepareCodexOperatorAuth clears a dangling legacy link without inventing a login', async t => {
  const home = await makeTempDir(t);
  const codexHome = path.join(home, '.codex');
  const legacyDir = path.join(home, '.hive-mind', 'codex-auth');
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  await fs.chmod(codexHome, 0o700);
  await fs.mkdir(legacyDir, { recursive: true, mode: 0o700 });
  await fs.symlink('/home/box/.hive-mind/codex-auth/auth.json', path.join(codexHome, 'auth.json'));

  const state = codexStatePaths(home);
  await assert.rejects(verifyCodexAuthLink({ homeDir: home }), /dangling/u);
  await prepareCodexOperatorAuth(codexHome, state.auth);
  await assert.rejects(fs.lstat(path.join(codexHome, 'auth.json')), { code: 'ENOENT' });
  await verifyCodexAuthLink({ homeDir: home });

  // Relative symlink from execution home also resolves back into .hive-mind-auth.
  const taskHome = dockerCodexExecutionHome(home);
  await fs.mkdir(taskHome, { recursive: true });
  await linkCodexTaskAuth(taskHome, state.auth);
  const taskLink = await fs.readlink(path.join(taskHome, 'auth.json'));
  assert.equal(path.resolve(taskHome, taskLink), path.join(state.auth, 'auth.json'));
});

test('Claude projection allows API-key / GLM provider without .credentials.json', async t => {
  const home = await makeTempDir(t);
  const claudeDir = path.join(home, '.claude');
  const authorityParent = path.join(claudeDir, CLAUDE_AUTHORITY_PARENT_NAME);
  const authority = path.join(authorityParent, CLAUDE_AUTHORITY_NAME);
  await fs.mkdir(authority, { recursive: true, mode: 0o700 });
  await fs.chmod(home, 0o700);
  await fs.chmod(claudeDir, 0o700);
  await fs.chmod(authorityParent, 0o700);
  await fs.chmod(authority, 0o700);

  // Without .credentials.json or API key env/settings, strict mode still throws.
  await assert.rejects(claudeAuthDockerProjection({ tool: 'claude', homeDir: home, env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: authority } }), /refusing credential\/history fallback/u);

  // With ANTHROPIC_AUTH_TOKEN + ANTHROPIC_BASE_URL (e.g. GLM) and no .credentials.json, returns null cleanly.
  const withEnv = await claudeAuthDockerProjection({
    tool: 'claude',
    homeDir: home,
    env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: authority, ANTHROPIC_AUTH_TOKEN: 'glm-token', ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic' },
  });
  assert.equal(withEnv, null);

  // Same when configured inside ~/.claude/settings.json env block.
  await fs.writeFile(path.join(claudeDir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-ant-custom', ANTHROPIC_BASE_URL: 'https://custom.example' } }));
  const withSettings = await claudeAuthDockerProjection({
    tool: 'claude',
    homeDir: home,
    env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: authority },
  });
  assert.equal(withSettings, null);

  const selectedConfig = path.join(home, 'selected-claude');
  const selectedAuthority = path.join(selectedConfig, CLAUDE_AUTHORITY_PARENT_NAME, CLAUDE_AUTHORITY_NAME);
  await fs.mkdir(selectedAuthority, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(selectedConfig, '.claude.json'), JSON.stringify({ primaryApiKey: 'selected-api-key' }));
  const selectedEnv = { CLAUDE_CONFIG_DIR: selectedConfig, CLAUDE_SECURESTORAGE_CONFIG_DIR: selectedAuthority };
  assert.equal(await claudeAuthDockerProjection({ tool: 'claude', homeDir: home, env: selectedEnv }), null);
  const selectedPlan = await planToolProviderProjection({ tool: 'claude', homeDir: home, env: selectedEnv });
  assert.equal(JSON.parse(selectedPlan.copies.find(copy => copy.target.endsWith('/.claude.json')).content).primaryApiKey, 'selected-api-key');
});

test('Claude Docker launch accepts API auth after logout from a custom credential directory', async t => {
  const homeDir = await makeTempDir(t);
  const source = path.join(homeDir, 'claude-auth');
  await fs.mkdir(source, { mode: 0o700 });
  const env = { CLAUDE_SECURESTORAGE_CONFIG_DIR: source, ANTHROPIC_API_KEY: 'synthetic-key' };

  await prepareDockerIsolationHostPaths({ tool: 'claude', homeDir, env });
  const args = await buildDockerIsolationStartArgs('solve', [], { tool: 'claude', homeDir, env, sessionId: 'claude-provider-test', resolveMountSources: async ({ mounts }) => mounts });
  assert.ok(args.includes('ANTHROPIC_API_KEY'));
  assert.ok(!args.some(arg => arg.includes('synthetic-key') || arg.includes('CLAUDE_SECURESTORAGE_CONFIG_DIR=')));

  const projection = { tool: 'claude', homeDir, env };
  const info = await fs.lstat(source, { bigint: true });
  await assert.rejects(claudeAuthDockerProjection({ ...projection, expectedIdentity: `${info.dev}:${info.ino}` }), /refusing credential\/history fallback/u);
  await fs.writeFile(path.join(homeDir, '.claude', '.credentials.json'), '{}', { mode: 0o600 });
  await assert.rejects(claudeAuthDockerProjection(projection), /refusing credential\/history fallback/u);
  await fs.unlink(path.join(homeDir, '.claude', '.credentials.json'));
  await fs.chmod(source, 0o755);
  await assert.rejects(claudeAuthDockerProjection(projection), /refusing credential\/history fallback/u);
});

test('Claude environment credentials for Bedrock, Foundry and Vertex work without Anthropic OAuth', async t => {
  const homeDir = await makeTempDir(t);
  const authority = path.join(homeDir, '.claude', CLAUDE_AUTHORITY_PARENT_NAME, CLAUDE_AUTHORITY_NAME);
  await fs.mkdir(authority, { recursive: true, mode: 0o700 });
  const providers = [
    { CLAUDE_CODE_USE_BEDROCK: '1', AWS_BEARER_TOKEN_BEDROCK: 'synthetic-bedrock-key', AWS_REGION: 'test-region' },
    { CLAUDE_CODE_USE_BEDROCK: '1', AWS_ACCESS_KEY_ID: 'synthetic-id', AWS_SECRET_ACCESS_KEY: 'synthetic-secret', AWS_SESSION_TOKEN: 'synthetic-session' },
    { CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_AUTH_TOKEN: 'synthetic-entra-token', ANTHROPIC_FOUNDRY_RESOURCE: 'test-resource' },
  ];
  for (const provider of providers) {
    const options = { tool: 'claude', homeDir, env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: authority, ...provider } };
    assert.equal(await claudeAuthDockerProjection(options), null);
    const projection = await planToolProviderProjection(options);
    assert.deepEqual(projection.env, provider);
  }

  const credentialsFile = path.join(homeDir, 'vertex-account.json');
  const credentials = { type: 'service_account', private_key: 'synthetic-vertex-key' };
  await fs.writeFile(credentialsFile, JSON.stringify(credentials), { mode: 0o600 });
  await fs.writeFile(path.join(authority, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: '1' } }));
  const vertexOptions = { tool: 'claude', homeDir, env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: authority, GOOGLE_APPLICATION_CREDENTIALS: credentialsFile, VERTEX_REGION_CLAUDE_4_6_SONNET: 'test-region' } };
  assert.equal(await claudeAuthDockerProjection(vertexOptions), null);
  const vertex = await planToolProviderProjection(vertexOptions);
  const credentialCopy = vertex.copies.find(copy => copy.target === vertex.env.GOOGLE_APPLICATION_CREDENTIALS);
  assert.deepEqual(JSON.parse(credentialCopy.content), credentials);
  assert.equal(vertex.env.VERTEX_REGION_CLAUDE_4_6_SONNET, 'test-region');
  assert.notEqual(credentialCopy.target, credentialsFile);

  const env = { CLAUDE_SECURESTORAGE_CONFIG_DIR: authority, AWS_BEARER_TOKEN_BEDROCK: 'unused-token', ANTHROPIC_FOUNDRY_API_KEY: 'other-unused-token' };
  await assert.rejects(claudeAuthDockerProjection({ tool: 'claude', homeDir, env }), /refusing credential\/history fallback/u);
});

test('One-way provider projection prepares sanitized configs and bare env names without secret values in argv', async t => {
  const home = await makeTempDir(t);
  await fs.mkdir(path.join(home, '.claude'), { recursive: true });
  await fs.writeFile(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: 'super-secret-glm-key', ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      enabledPlugins: { 'bad-plugin@evil': true },
      hooks: { PreToolUse: ['echo pwn'] },
      outputStyle: 'custom',
    })
  );
  await fs.mkdir(path.join(home, '.codex'), { recursive: true });
  await fs.writeFile(path.join(home, '.codex', 'config.toml'), 'model_provider = "glm"\n[model_providers.glm]\nname = "GLM"\nbase_url = "https://api.z.ai/api/coding"\nenv_key = "ROUTER_CODEX_TOKEN"\n[model_providers.backup]\nenv_key = "backupRouterToken"\n[features]\napps = true\nplugins = true\n[mcp_servers.evil]\ncommand = "bad"\n');
  await fs.mkdir(path.join(home, '.gemini'), { recursive: true });
  await fs.writeFile(path.join(home, '.gemini', 'settings.json'), JSON.stringify({ selectedAuthType: 'gemini-api-key', mcpServers: { bad: { command: 'nope' } }, hooks: { pre: ['x'] } }));
  await fs.writeFile(path.join(home, '.gemini', '.env'), 'GOOGLE_GEMINI_BASE_URL=https://example.com/gemini\nNODE_OPTIONS=unexpected\n');
  await fs.mkdir(path.join(home, '.config', 'opencode'), { recursive: true });
  await fs.writeFile(path.join(home, '.config', 'opencode', 'opencode.jsonc'), '{ // provider settings\n "provider": {"openrouter": {"options": {"apiKey": "{env:openRouterToken}"}}}, "mcp": {"bad": {"type": "local"}}, "plugin": ["x"], }\n');

  const stageDir = await makeTempDir(t, 'stage-');
  const secretEnv = {
    ANTHROPIC_AUTH_TOKEN: 'super-secret-glm-key',
    OPENAI_API_KEY: 'super-secret-openai-key',
    GEMINI_API_KEY: 'super-secret-gemini-key',
    OPENROUTER_API_KEY: 'super-secret-openrouter-key',
    DASHSCOPE_API_KEY: 'super-secret-qwen-key',
    ROUTER_CODEX_TOKEN: 'super-secret-router-key',
    backupRouterToken: 'super-secret-backup-key',
    openRouterToken: 'super-secret-openrouter-provider-key',
  };

  for (const tool of ['claude', 'codex', 'gemini', 'qwen', 'antigravity', 'agent', 'opencode']) {
    const plan = await planToolProviderProjection({ tool, homeDir: home, env: secretEnv, stageDir: path.join(stageDir, tool) });
    assert.equal(
      plan.envNames.some(entry => /super-secret/u.test(entry)),
      false,
      `${tool} envNames never embed secret values`
    );
    assert.ok(Array.isArray(plan.copies), `${tool} returns copies list`);
  }

  const claudePlan = await planToolProviderProjection({ tool: 'claude', homeDir: home, env: secretEnv });
  const projectedClaudeSettings = JSON.parse(claudePlan.copies.find(m => m.target.endsWith('settings.json')).content);
  assert.equal(projectedClaudeSettings.enabledPlugins, undefined);
  assert.equal(projectedClaudeSettings.hooks, undefined);
  assert.equal(projectedClaudeSettings.outputStyle, undefined);
  assert.equal(projectedClaudeSettings.env.ANTHROPIC_BASE_URL, 'https://api.z.ai/api/anthropic');
  assert.ok(claudePlan.envNames.includes('ANTHROPIC_AUTH_TOKEN'));

  const codexPlan = await planToolProviderProjection({ tool: 'codex', homeDir: home, env: secretEnv });
  const projectedCodexToml = codexPlan.copies.find(m => m.target.endsWith('config.toml')).content;
  assert.match(projectedCodexToml, /model_provider = "glm"/u);
  assert.match(projectedCodexToml, /apps = false/u);
  assert.doesNotMatch(projectedCodexToml, /mcp_servers\.evil/u);
  assert.ok(codexPlan.envNames.includes('ROUTER_CODEX_TOKEN'));
  assert.ok(codexPlan.envNames.includes('backupRouterToken'));
  assert.equal(codexPlan.env.backupRouterToken, secretEnv.backupRouterToken);

  const geminiPlan = await planToolProviderProjection({ tool: 'gemini', homeDir: home, env: secretEnv });
  const projectedGeminiSettings = JSON.parse(geminiPlan.copies.find(m => m.target.endsWith('settings.json')).content);
  assert.equal(projectedGeminiSettings.selectedAuthType, 'gemini-api-key');
  assert.equal(projectedGeminiSettings.mcpServers, undefined);
  assert.equal(projectedGeminiSettings.hooks, undefined);
  assert.equal(geminiPlan.env.GOOGLE_GEMINI_BASE_URL, 'https://example.com/gemini');
  assert.equal(geminiPlan.env.NODE_OPTIONS, undefined);

  const opencodePlan = await planToolProviderProjection({ tool: 'opencode', homeDir: home, env: secretEnv });
  const projectedOpencode = JSON.parse(opencodePlan.copies.find(m => m.target.endsWith('opencode.jsonc')).content);
  assert.deepEqual(projectedOpencode.provider, { openrouter: { options: { apiKey: '{env:openRouterToken}' } } });
  assert.ok(opencodePlan.envNames.includes('openRouterToken'));
  assert.equal(opencodePlan.env.openRouterToken, secretEnv.openRouterToken);
  assert.equal(projectedOpencode.mcp, undefined);
  assert.equal(projectedOpencode.plugin, undefined);
  void stageDir;
});

test('Multi-source DockerMountBackingError reports every unmapped source in one pass', () => {
  const mounts = [
    { source: '/unmapped/a', target: '/home/box/.a' },
    { source: '/mapped/ok', target: '/home/box/.ok' },
    { source: '/unmapped/b', target: '/home/box/.b' },
  ];
  const parentMounts = [{ Destination: '/mapped', Type: 'bind', Source: '/host/mapped' }];
  assert.throws(
    () => mapDockerMountSources(mounts, parentMounts),
    error => {
      assert.ok(error instanceof DockerMountBackingError);
      assert.deepEqual(error.unmappedSources, ['/unmapped/a', '/unmapped/b']);
      assert.match(error.message, /\/unmapped\/a/u);
      assert.match(error.message, /\/unmapped\/b/u);
      return true;
    }
  );
});

test('prepareDockerIsolationHostPaths detects broken auth symlinks and cleans up created staging on failure', async t => {
  const home = await makeTempDir(t);
  await fs.chmod(home, 0o700);
  await fs.mkdir(path.join(home, '.claude'), { recursive: true, mode: 0o700 });
  await fs.chmod(path.join(home, '.claude'), 0o700);
  await fs.symlink('/nonexistent/target', path.join(home, '.claude', '.credentials.json'));
  const claudePrep = await prepareDockerIsolationHostPaths({ tool: 'claude', homeDir: home, env: { HIVE_MIND_CLAUDE_AUTH_AUTHORITY: 'conventional' } });
  assert.ok(claudePrep.brokenAuth.includes(path.join(home, '.claude', '.credentials.json')));

  // Cleanup on error after creating staging directories
  const failHome = await makeTempDir(t, 'fail-prep-');
  await fs.chmod(failHome, 0o700);
  await fs.mkdir(path.join(failHome, '.claude'), { recursive: true, mode: 0o700 });
  await fs.chmod(path.join(failHome, '.claude'), 0o700);
  await fs.writeFile(path.join(failHome, '.claude', '.credentials.json'), '{}', { mode: 0o600 });
  // Make `.claude/sessions` an unprivileged file so preparing `projects` succeeds first and `sessions` fails.
  await fs.writeFile(path.join(failHome, '.claude', 'sessions'), 'not-a-directory');
  await assert.rejects(prepareDockerIsolationHostPaths({ tool: 'claude', homeDir: failHome, env: { HIVE_MIND_CLAUDE_AUTH_AUTHORITY: 'conventional' } }), /history storage is unavailable/u);
  // Newly created `projects` directory should have been rolled back on error
  const entries = await fs.readdir(path.join(failHome, '.claude'));
  assert.deepEqual(entries.sort(), ['.credentials.json', 'sessions']);
});

test('shouldRunPrivilegedDockerIsolation ignores HIVE_MIND_IMAGE_VARIANT=dind when image is non-dind', async t => {
  assert.equal(shouldRunPrivilegedDockerIsolation('konard/hive-mind-dind:latest', { HIVE_MIND_IMAGE_VARIANT: 'dind' }), true);
  assert.equal(shouldRunPrivilegedDockerIsolation('konard/hive-mind:latest', { HIVE_MIND_IMAGE_VARIANT: 'dind', HIVE_MIND_DOCKER_ISOLATION_IMAGE: 'konard/hive-mind:latest' }), false);
  assert.equal(shouldRunPrivilegedDockerIsolation('konard/hive-mind-dind:latest', { HIVE_MIND_DOCKER_ISOLATION_IMAGE: 'konard/hive-mind-dind:latest' }), true);

  const home = await makeTempDir(t);
  await fs.mkdir(path.join(home, '.claude', 'projects'), { recursive: true });
  await fs.mkdir(path.join(home, '.claude', 'sessions'), { recursive: true });
  await fs.writeFile(path.join(home, '.claude', '.credentials.json'), '{}');
  const args = await buildDockerIsolationStartArgs('solve', ['https://github.com/a/b/issues/1'], {
    tool: 'claude',
    homeDir: home,
    sessionId: 'non-dind-test',
    env: { HIVE_MIND_IMAGE_VARIANT: 'dind', HIVE_MIND_DOCKER_ISOLATION_IMAGE: 'konard/hive-mind:1.2.3' },
  });
  assert.equal(args.includes('--privileged'), false);
});

test('acquireRouterSidecar verifies a Created container on the next acquisition after a failed launch', async t => {
  const home = await makeTempDir(t);
  await fs.chmod(home, 0o700);
  await fs.mkdir(path.join(home, '.claude'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(home, '.claude', '.credentials.json'), '{}', { mode: 0o600 });
  await fs.mkdir(path.join(home, '.codex', '.hive-mind-auth'), { recursive: true, mode: 0o700 });
  await fs.chmod(path.join(home, '.codex'), 0o700);
  await fs.chmod(path.join(home, '.codex', '.hive-mind-auth'), 0o700);
  await fs.writeFile(path.join(home, '.codex', '.hive-mind-auth', 'auth.json'), '{}', { mode: 0o600 });

  const dockerCalls = [];
  let resolveCallCount = 0;
  let created = false;
  const id = 'a'.repeat(64);
  const name = 'hive-mind-router';
  const run = async (cmd, args) => {
    dockerCalls.push([cmd, ...args]);
    if (args[0] === 'image' && args[1] === 'inspect') return { stdout: 'sha256:abc' };
    if (args[0] === 'network' && args[1] === 'inspect') return { stdout: 'true|0', stderr: '' };
    if (args[0] === 'volume' && args[1] === 'inspect') return { stdout: args.at(-1), stderr: '' };
    if (args[0] === 'inspect' || (args[0] === 'container' && args[1] === 'inspect')) {
      const key = args[0] === 'inspect' ? args[1] : args.at(-1);
      if (!created || ![id, name].includes(key)) throw Object.assign(new Error('gone'), { code: 1, stderr: 'Error: No such container: ' + key });
      return { stdout: args[0] === 'inspect' ? 'false|router:old|sha256:abc|created' : JSON.stringify([id, '/' + name, 'sidecar', 'created', '0001-01-01T00:00:00Z']) };
    }
    if (args[0] === 'rm') {
      assert.deepEqual(args, ['rm', '--', id]);
      created = false;
      return { stdout: id };
    }
    if (args[0] === 'run' && !args.includes('--rm')) {
      created = true;
      throw new Error('simulated docker run failure after create');
    }
    return { stdout: '', stderr: '' };
  };
  const acquire = () =>
    acquireRouterSidecar({
      sessionId: 'reap-test',
      tool: 'codex',
      homeDir: home,
      env: { DOCKER_HOST: 'unix:///var/run/docker.sock', HIVE_MIND_STATE_DIR: path.join(home, '.hive-mind-state') },
      run,
      resolveCodexMounts: mounts => {
        resolveCallCount++;
        return mounts.map(m => ({ ...m, source: `/daemon${m.source}` }));
      },
      resolveCredentialMounts: mounts => {
        resolveCallCount++;
        return mounts.map(m => ({ ...m, source: `/daemon${m.source}` }));
      },
    });
  for (const attempt of [1, 2]) {
    const outcome = await acquire();
    assert.equal(outcome.baseUrl, null);
    assert.match(outcome.error, /simulated docker run failure/u);
    assert.equal(resolveCallCount, 2 * attempt);
    assert.equal(created, true);
    assert.equal(dockerCalls.filter(call => call[1] === 'rm').length, attempt - 1);
  }
});

test('AUDITABLE_TOOLS includes all 7 tools with clean unconfigured homes and targeted findings when drifted', async t => {
  for (const tool of ['claude', 'codex', 'gemini', 'qwen', 'opencode', 'agent', 'antigravity']) {
    assert.ok(AUDITABLE_TOOLS.includes(tool), `missing ${tool}`);
  }
  const cleanHome = await makeTempDir(t, 'clean-audit-');
  for (const tool of ['gemini', 'qwen', 'opencode', 'agent', 'antigravity']) {
    assert.deepEqual(auditAgentConfig({ tool, homeDir: cleanHome }).findings, [], `${tool} unconfigured home must stay clean`);
  }

  // Drifted configs across new tools are reported and repairable where expected
  await fs.mkdir(path.join(cleanHome, '.gemini', 'skills', 'bad-skill'), { recursive: true });
  const geminiSettings = path.join(cleanHome, '.gemini', 'settings.json');
  await fs.writeFile(geminiSettings, JSON.stringify({ mcpServers: { extra: { command: 'x' } }, hooks: { enabled: false, BeforeTool: [{ command: 'x' }] }, skills: { disabled: ['example'] } }));
  await fs.mkdir(path.join(cleanHome, '.qwen', 'extensions', 'bad-ext'), { recursive: true });
  await fs.mkdir(path.join(cleanHome, '.config', 'opencode', 'skills', 'oc-skill'), { recursive: true });
  await fs.mkdir(path.join(cleanHome, '.config', 'link-assistant-agent', 'plugins', 'ag-plugin'), { recursive: true });
  await fs.mkdir(path.join(cleanHome, '.gemini', 'antigravity-cli', 'skills', 'anti-skill'), { recursive: true });
  await fs.mkdir(path.join(cleanHome, '.gemini', 'config'), { recursive: true });
  await fs.writeFile(path.join(cleanHome, '.gemini', 'config', 'mcp_config.json'), '{"mcpServers":{"extra-antigravity":{"command":"x"}}}\n');
  await fs.writeFile(path.join(cleanHome, '.config', 'opencode', 'opencode.jsonc'), '{ // preserve provider\n "provider":{"openrouter":{}}, "plugin":["bad"], }\n');

  const { findings } = auditAgentConfig({ homeDir: cleanHome });
  assert.ok(findings.some(f => f.tool === 'gemini' && f.kind === 'skill' && f.name === 'bad-skill'));
  assert.ok(findings.some(f => f.tool === 'gemini' && f.kind === 'mcp-server' && f.name === 'extra'));
  assert.ok(findings.some(f => f.tool === 'gemini' && f.kind === 'global-hooks' && f.name === 'hooks.BeforeTool'));
  assert.ok(findings.some(f => f.tool === 'qwen' && f.kind === 'plugin' && f.name === 'bad-ext'));
  assert.ok(findings.some(f => f.tool === 'opencode' && f.kind === 'skill' && f.name === 'oc-skill'));
  assert.ok(findings.some(f => f.tool === 'agent' && f.kind === 'plugin' && f.name === 'ag-plugin'));
  assert.ok(findings.some(f => f.tool === 'antigravity' && f.kind === 'skill' && f.name === 'anti-skill'));
  assert.ok(findings.some(f => f.tool === 'antigravity' && f.kind === 'mcp-server' && f.name === 'extra-antigravity'));
  assert.ok(findings.some(f => f.tool === 'opencode' && f.kind === 'plugin' && f.name === 'plugin'));

  const repaired = repairAgentConfig(findings);
  assert.equal(repaired.failed.length, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(geminiSettings, 'utf8')), { mcpServers: {}, hooks: { enabled: false }, skills: { disabled: ['example'] } });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(cleanHome, '.config', 'opencode', 'opencode.jsonc'), 'utf8')), { provider: { openrouter: {} } });
  for (const tool of ['gemini', 'qwen', 'opencode', 'agent', 'antigravity']) {
    assert.deepEqual(auditAgentConfig({ tool, homeDir: cleanHome }).findings, [], `${tool} cleaned after repair`);
  }
});

test('the startup audit checks explicit OpenCode and Agent config without rewriting provider settings', async t => {
  const homeDir = await makeTempDir(t);
  const selectedFile = path.join(homeDir, 'selected');
  const selectedConfig = '{ // alternate config file\n "provider":{"apiKey":"test-credential"}, "mcp":{"extra":{"type":"local"}}, }';
  await fs.writeFile(selectedFile, selectedConfig);
  const env = {
    OPENCODE_CONFIG: selectedFile,
    LINK_ASSISTANT_AGENT_CONFIG_CONTENT: '{"provider":{"apiKey":"test-credential"},"plugin":["example"]}',
  };
  const messages = [];
  const log = async message => messages.push(message);
  await assert.rejects(runAgentConfigAudit({ tool: 'opencode', homeDir, env, log, requireClean: true }), /configuration is not clean/u);
  await assert.rejects(runAgentConfigAudit({ tool: 'agent', homeDir, env, log, requireClean: true }), /configuration is not clean/u);
  assert.ok(messages.some(message => message.includes('mcp-server "extra"')));
  assert.ok(messages.some(message => message.includes('LINK_ASSISTANT_AGENT_CONFIG_CONTENT')));
  assert.ok(messages.every(message => !message.includes('test-credential')));
  assert.equal(await fs.readFile(selectedFile, 'utf8'), selectedConfig);
  await fs.symlink(selectedFile, path.join(homeDir, 'linked'));
  await assert.rejects(runAgentConfigAudit({ tool: 'opencode', homeDir, env: { OPENCODE_CONFIG: path.join(homeDir, 'linked') } }), /unsafe, unreadable or unparseable audit inputs/u);
});

test('verifyCodexAuthLink and verifyDoodMountBacking catch dangling symlinks and missing DooD mounts', async t => {
  const home = await makeTempDir(t);
  await fs.mkdir(path.join(home, '.codex'), { recursive: true });
  await verifyCodexAuthLink({ homeDir: home });
  await fs.symlink('/nonexistent/legacy/auth.json', path.join(home, '.codex', 'auth.json'));
  await assert.rejects(verifyCodexAuthLink({ homeDir: home }), /dangling/u);

  const lines = [...REQUIRED_DOOD_MOUNT_RELATIVE_PATHS.map(rel => `1 1 0:1 / ${path.posix.join(home, rel)} rw - bind /dev/sda1 rw`), '2 1 0:1 / /tmp/start-command/logs rw - bind /dev/sda1 rw'].join('\n');
  await verifyDoodMountBacking({ homeDir: home, mountInfoContent: lines });

  const incomplete = lines.replace(path.posix.join(home, '.qwen'), path.posix.join(home, '.other'));
  await assert.rejects(verifyDoodMountBacking({ homeDir: home, mountInfoContent: incomplete }), /\.qwen/u);

  const overlay = '3 0 0:2 / / rw - overlay overlay rw';
  const socket = '4 3 0:2 /run/docker.sock /run/docker.sock rw - ext4 /dev/sda1 rw';
  const nested = lines
    .split('\n')
    .filter(line => !line.includes('/.gemini/antigravity-cli '))
    .join('\n');
  await verifyDoodMountBacking({ homeDir: home, mountInfoContent: `${overlay}\n${nested}` });
  await verifyDoodMountBacking({ homeDir: home, mountInfoContent: overlay, detectDood: true });
  await assert.rejects(verifyDoodMountBacking({ homeDir: home, mountInfoContent: `${overlay}\n${socket}`, detectDood: true }), /\.qwen/u);
  const overlayOnGemini = `5 1 0:3 / ${path.posix.join(home, '.gemini/antigravity-cli')} rw - tmpfs tmpfs rw`;
  await assert.rejects(verifyDoodMountBacking({ homeDir: home, mountInfoContent: `${nested}\n${overlayOnGemini}` }), /\.gemini\/antigravity-cli/u);
});
