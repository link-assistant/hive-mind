/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCloudUrl } from '../src/lib/git-hosting/hosts.mjs';
import { routerHostingGrant } from '../src/lib/router/hosting.mjs';
import { acquireRouterForTask } from '../src/lib/router/task-isolation.mjs';
import { prepareDockerIsolationStart } from '../src/lib/docker/isolation/index.mjs';
import { inspectRouterTaskEnvironment } from '../src/lib/router/task-auth.mjs';
import { buildRouterTaskEnv, hasUseRouterFlag, resolveRouterBaseUrl, resolveRouterTaskRoute } from '../src/lib/router/isolation.mjs';
import { resolveRouterRouteDialect, buildRouterServiceUrl } from '../src/lib/router/routes.mjs';
import { registerRouterProvider, issueRouterTaskToken, acquireRouterSidecar } from '../src/lib/router/sidecar.mjs';
import { inspectRouterAuthSurface } from '../src/lib/router/auth-guard.mjs';

const key = 'gitlab.com/group/sub/project';
const url = 'https://' + key;
const target = parseCloudUrl(url);
const contents = JSON.stringify({ [key]: { GITLAB_TOKEN: 'project' } });
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'grant-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'private');
  await writeFile(file, contents, { mode: 0o600 });
  return { HIVE_MIND_ROUTER_HOSTING_FILE: file, HIVE_MIND_USE_ROUTER: '1' };
}
test('revocation between validation and lease acquisition stops before a side effect', async t => {
  const env = await fixture(t);
  const routerGrant = await routerHostingGrant(target, env);
  await writeFile(env.HIVE_MIND_ROUTER_HOSTING_FILE, '{}');
  let calls = 0;
  const result = await acquireRouterForTask({
    backend: 'docker',
    env,
    target,
    routerGrant,
    log: null,
    acquire: async () => {
      calls++;
      return { token: 'issued' };
    },
  });
  assert.equal(calls, 0);
  assert.match(result.error, /credential/);
});
test('Docker preparation checks the original project grant again after a lease', async t => {
  const env = await fixture(t);
  const routerGrant = await routerHostingGrant(target, env);
  const launch = () => prepareDockerIsolationStart('solve', [url], { env, routerGrant, routerToken: 'issued', sessionId: 'grant-check', homeDir: '/home/box', existsSync: () => true, installGuard: () => ({ installed: true, dir: '/guard' }) });
  assert.equal((await launch()).launchEnv.GITLAB_TOKEN, 'project');
  await writeFile(env.HIVE_MIND_ROUTER_HOSTING_FILE, contents.replace('"project"', '"rotated"'));
  await assert.rejects(launch, /credential/);
  await writeFile(env.HIVE_MIND_ROUTER_HOSTING_FILE, contents);
  routerGrant.vars.GH_TOKEN = 'unrelated';
  await assert.rejects(launch, /credential/);
});
test('duplicate project and credential keys, invalid bytes and invalid bearer values give sanitized refusals', async t => {
  const env = await fixture(t);
  for (const data of ['{"gitlab.com/group/sub/\\u0070roject":{},' + contents.slice(1), contents.replace('"GITLAB_TOKEN"', '"GITLAB_\\u0054OKEN":"canary","GITLAB_TOKEN"'), Buffer.concat([Buffer.from(contents.slice(0, -3)), Buffer.from([255]), Buffer.from('"}}')]), contents.replace('"project"', '"canary token"'), contents.replace('"project"', '"canary\\u0001"')]) {
    await writeFile(env.HIVE_MIND_ROUTER_HOSTING_FILE, data);
    await assert.rejects(routerHostingGrant(target, env), /^Error: Router isolation requires a dedicated GitLab credential for the exact target in HIVE_MIND_ROUTER_HOSTING_FILE\.$/);
  }
});
test('Bitbucket app passwords require a selected user and account targets remain supported', async t => {
  const env = await fixture(t);
  const owner = parseCloudUrl('https://bitbucket.org/group');
  const grant = { BITBUCKET_APP_PASSWORD: 'app-secret' };
  const save = () => writeFile(env.HIVE_MIND_ROUTER_HOSTING_FILE, JSON.stringify({ 'bitbucket.org/group': grant }));
  await save();
  await assert.rejects(routerHostingGrant(owner, env), /credential/);
  grant.BITBUCKET_USERNAME = 'bot';
  await save();
  assert.deepEqual((await routerHostingGrant(owner, env)).vars, grant);
});
test('only option positions select routing', () => {
  assert.equal(hasUseRouterFlag(['--', '--use-router']), false);
  assert.equal(hasUseRouterFlag(['--use-router', 'false']), false);
  assert.equal(hasUseRouterFlag(['--use-router=true', '--no-use-router']), false);
  assert.equal(hasUseRouterFlag(['--use-router=false', '--use-router', '--', '--no-use-router']), true);
});
test('the declared model and GitHub origins cannot silently discard routing fields', () => {
  for (const raw of ['https://host.invalid/a/..', 'https://host.invalid?', 'https://host.invalid#', 'https://host.\tinvalid', 'https://canary@host.invalid', 'https:host.invalid']) {
    const result = resolveRouterBaseUrl({ env: { HIVE_MIND_ROUTER_URL: raw } });
    assert.equal(result.baseUrl, null);
    assert.doesNotMatch(result.error, /canary/);
    assert.match(resolveRouterTaskRoute({ env: { HIVE_MIND_ROUTER_GH_HOST: raw } }).error, /GH_HOST/);
  }
  assert.equal(resolveRouterTaskRoute({ env: { HIVE_MIND_ROUTER_GH_HOST: 'https://bad.invalid/path', HIVE_MIND_ROUTER_GITHUB: '0' } }).error, null);
});
test('route tables never select inherited entries', () => {
  for (const name of ['constructor', '__proto__']) {
    const { error, dialect } = resolveRouterRouteDialect({ env: { HIVE_MIND_ROUTER_ROUTES: name } });
    assert.ok(error);
    assert.equal(buildRouterServiceUrl({ baseUrl: url, dialect, service: name }), null);
  }
});
test('matching native and Router environment values still require a usable task token', () => {
  for (const token of ['internal space', 'line\nbreak', 'invalid\x7f']) {
    const env = buildRouterTaskEnv({ token, baseUrl: 'https://router.invalid' });
    const violations = inspectRouterTaskEnvironment({ env });
    assert.equal(violations.length, 1);
    assert.ok(!JSON.stringify(violations).includes(token));
  }
});

test('unexpected Router issuance output cannot enter diagnostics or become a lease', async () => {
  for (const stdout of ['canary', 'la_sk_partial', 'la_sk_x.e30.y', 'la_sk_h.eyJzdWIiOiJhIn0.s\ncanary']) {
    const result = await issueRouterTaskToken({ sessionId: 'grant-check', run: async () => ({ stdout }) });
    assert.equal(result.token, null);
    assert.ok(result.error);
    assert.doesNotMatch(result.error, /canary/);
  }
  const failure = await issueRouterTaskToken({
    sessionId: 'grant-check',
    run: async () => {
      throw Object.assign(new Error('canary'), { stderr: 'canary', code: 1 });
    },
  });
  assert.doesNotMatch(failure.error, /canary/);
});
test('external lease and container builder refuse a malformed model token before use', async () => {
  const token = 'bad\nvalue';
  const env = { HIVE_MIND_USE_ROUTER: '1', HIVE_MIND_ROUTER_URL: 'https://router.invalid', HIVE_MIND_ROUTER_TOKEN: token };
  const result = await acquireRouterSidecar({ sessionId: 'grant-check', env, log: null });
  assert.equal(result.token, null);
  assert.match(result.error, /TOKEN/);
  await assert.rejects(prepareDockerIsolationStart('solve', ['https://github.com/a/b'], { env, routerToken: token, sessionId: 'grant-check', homeDir: '/home/box', existsSync: () => true, installGuard: () => ({ installed: true, dir: '/guard' }) }), /token/);
});

test('a failed diagnostic sink cannot hide token issuance or prevent lease handoff', async t => {
  const diagnostics = [];
  t.mock.method(console, 'warn', msg => diagnostics.push(msg));
  const log = async () => {
    throw new Error('private sink');
  };
  const issued = await issueRouterTaskToken({ sessionId: 'grant-check', verbose: true, log, run: async () => ({ stdout: 'la_sk_h.eyJzdWIiOiJhIn0.s' }) });
  assert.equal(issued.tokenId, 'a');
  const result = await acquireRouterForTask({ backend: 'docker', env: { HIVE_MIND_USE_ROUTER: '1' }, sessionId: 'grant-check', log, acquire: async () => issued });
  assert.equal(result.router.tokenId, 'a');
  assert.ok(diagnostics.length >= 2);
  assert.doesNotMatch(diagnostics.join(' '), /private sink|la_sk_/);
});
for (const [tool, selector, file, text] of [
  ['claude', 'CLAUDE_CONFIG_DIR', '.credentials.json', '{}'],
  ['agent', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', '.credentials.json', '{}'],
  ['codex', 'CODEX_HOME', 'auth.json', '{"OPENAI_API_KEY":"canary"}'],
  ['opencode', 'GH_CONFIG_DIR', 'hosts.yml', 'oauth_token: canary'],
  ['qwen', 'XDG_CONFIG_HOME', 'gh/hosts.yml', 'oauth_token: canary'],
]) {
  test('Router inspects ' + selector + ' relative to the native task workspace', async t => {
    const homeDir = await mkdtemp(join(tmpdir(), 'native-check-'));
    t.after(() => rm(homeDir, { recursive: true, force: true }));
    const cwd = join(homeDir, 'workspace');
    const selected = join(cwd, 'selected', file);
    await mkdir(join(selected, '..'), { recursive: true });
    await writeFile(selected, text);
    const env = { ...buildRouterTaskEnv({ tool, token: 'routed', baseUrl: 'https://router.invalid' }), [selector]: 'selected' };
    const result = inspectRouterAuthSurface({ tool, env, homeDir, cwd });
    assert.ok(result.violations.some(item => item.path === selected));
    assert.doesNotMatch(JSON.stringify(result), /canary/);
  });
}

test('native credential checks refuse ambiguous authentication roots', () => {
  const homeDir = join(tmpdir(), 'synthetic-home');
  const cwd = join(homeDir, 'workspace');
  for (const tool of ['gemini', 'qwen']) {
    const selector = tool.toUpperCase() + '_AUTH_HOME';
    const env = { [selector]: '../untrusted' };
    const { violations, checked } = inspectRouterAuthSurface({ homeDir, cwd, env, tool });
    assert.equal(checked, 0);
    assert.equal(violations[0].kind, 'inspection');
    assert.doesNotMatch(violations[0].reason, /untrusted/);
  }
});

test('provider registration never copies arguments into diagnostics even when the sink refuses them', async t => {
  const messages = [];
  t.mock.method(console, 'warn', value => messages.push(value));
  const log = async value => {
    messages.push(value);
    throw new Error('sink unavailable');
  };
  const result = await registerRouterProvider({ providerArgs: ['providers', 'add', '--name', 'canary', '--api-key', 'canary'], run: async () => ({ stdout: '' }), verbose: true, log });
  assert.equal(result.registered, true);
  assert.match(messages[0], /registered provider/);
  assert.doesNotMatch(messages.join(' '), /canary/);
});
