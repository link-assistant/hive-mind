// @hive-mind-test-suite default
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareDockerIsolationStart, executeWithIsolation } from '../src/lib/docker/isolation/index.mjs';
import { acquireRouterForTask, attachRouterTaskContainer } from '../src/lib/router/task-isolation.mjs';
import { parseUrl, getProvider } from '../src/lib/git-hosting/index.mjs';

import { withTarget } from '../src/lib/git-hosting/context.mjs';
import { ensureAuthenticatedGitTransport } from '../src/lib/github/repositories/git-auth-transport.mjs';

const gitlab = 'https://gitlab.com/group/sub/project/-/issues/13';
const bitbucket = 'https://bitbucket.org/group/project/pull-requests/13';
const entries = {
  'gitlab.com/group/sub/project': { GITLAB_TOKEN: 'project-access' },
  'bitbucket.org/group/project': { BITBUCKET_EMAIL: 'bot@example.invalid', BITBUCKET_API_TOKEN: 'bot-access', BITBUCKET_FORK_WORKSPACE: 'fork-team' },
};
const options = { sessionId: 'host-902', homeDir: '/home/box', existsSync: () => true, routerToken: 'model-lease', installGuard: () => ({ installed: true, dir: '/guard' }) };

async function fixture(t, data = entries) {
  const dir = await mkdtemp(join(tmpdir(), 'hive-routed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'private.json');
  await writeFile(file, JSON.stringify(data), { mode: 0o600 });
  return { HIVE_MIND_ROUTER_HOSTING_FILE: file, HIVE_MIND_USE_ROUTER: '1', GH_TOKEN: 'native-gh', GITLAB_TOKEN: 'native-gl', BITBUCKET_ACCESS_TOKEN: 'native-bb', HIVE_MIND_ROUTER_GH_HOST: 'gh.example.com' };
}

test('routed tasks separate model and project authority through launch, Git and API calls', async t => {
  const env = await fixture(t);
  for (const url of [gitlab, bitbucket]) {
    const target = parseUrl(url);
    const gl = target.provider === 'gitlab';
    const project = entries[target.hostname + '/' + target.owner + '/' + target.repo];
    const { launchEnv, startArgs, mountTargets } = await prepareDockerIsolationStart('solve', [url], { ...options, env });
    assert.equal(launchEnv.ANTHROPIC_API_KEY, options.routerToken);
    assert.ok(startArgs.includes('GIT_CONFIG_KEY_0=core.hooksPath'));
    assert.ok(!mountTargets.includes('/home/box/.config/gh'));
    for (const [key, value] of Object.entries(project)) {
      assert.equal(launchEnv[key], value);
      assert.ok(startArgs.includes(key));
    }
    const command = startArgs.join(' ');
    for (const secret of [options.routerToken, ...Object.values(project), env.HIVE_MIND_ROUTER_HOSTING_FILE]) assert.ok(!command.includes(secret));
    assert.doesNotMatch(JSON.stringify({ startArgs, launchEnv }), /native-|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GH_HOST|insteadOf|github\.com/);
    const p = getProvider(target.provider, {
      env: launchEnv,
      apiOnly: true,
      fetch: async (endpoint, init) => {
        assert.equal(new URL(endpoint).hostname, gl ? 'gitlab.com' : 'api.bitbucket.org');
        assert.equal(init.headers.Authorization, gl ? 'Bearer project-access' : 'Basic ' + Buffer.from('bot@example.invalid:bot-access').toString('base64'));
        return new globalThis.Response('{}');
      },
    });
    await p.getRepository(target);
    const gitEnv = { ...launchEnv, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath' };
    await withTarget(target, () => ensureAuthenticatedGitTransport({ env: gitEnv }));
    assert.equal(gitEnv.GIT_CONFIG_KEY_1, `http.https://${target.hostname}/.extraheader`);
    assert.equal(gitEnv.GIT_CONFIG_VALUE_1, 'Authorization: Basic ' + Buffer.from(gl ? 'oauth2:project-access' : 'x-bitbucket-api-token-auth:bot-access').toString('base64'));
  }
});

test('GitLab and Bitbucket leases cannot address a real GitHub repository or install GitHub interception', async t => {
  const env = { ...(await fixture(t)), HIVE_MIND_ROUTER_RECORD_CONVERSATIONS: '1' };
  for (const url of [gitlab, bitbucket]) {
    let lease;
    const result = await acquireRouterForTask({
      backend: 'docker',
      sessionId: options.sessionId,
      env,
      target: parseUrl(url),
      githubRepo: 'group/project',
      log: null,
      acquire: async input => {
        lease = input;
        return { token: options.routerToken };
      },
    });
    assert.equal(result.error, null);
    assert.equal(lease.githubRepo, 'no-github.invalid/none');
    assert.equal(result.router.githubMode, 'off');
    let wiring;
    await attachRouterTaskContainer({
      router: result.router,
      attach: async () => ({ attached: true }),
      wire: async input => {
        wiring = input;
        return { wired: true };
      },
    });
    assert.equal(wiring.githubMode, 'off');
  }
});

test('missing, malformed and cross-project grants fail before lease acquisition without leaking secrets', async t => {
  const env = await fixture(t, { ...entries, 'gitlab.com/group/project': { GH_TOKEN: 'private-sentinel' } });
  for (const url of ['https://gitlab.com/group/project', 'https://bitbucket.org/group/different', 'https://gitlab.com/group/sub/project-other']) {
    await assert.rejects(prepareDockerIsolationStart('solve', [url], { ...options, env }), /Router.*credential/);
    const result = await executeWithIsolation('solve', [url, '--use-router'], { backend: 'docker', env });
    assert.equal(result.success, false);
    assert.match(result.error, /Router.*credential/);
    assert.ok(!result.error.includes('sentinel'));
  }
});

test('external routers require a separately assigned model token for the selected project', async t => {
  const env = { ...(await fixture(t)), HIVE_MIND_ROUTER_URL: 'https://models.example.org', HIVE_MIND_ROUTER_TOKEN: 'shared-gh' };
  const acquire = () => acquireRouterForTask({ backend: 'docker', sessionId: options.sessionId, env, target: parseUrl(gitlab), log: null });
  assert.match((await acquire()).error, /model token/);
  await writeFile(env.HIVE_MIND_ROUTER_HOSTING_FILE, JSON.stringify({ 'gitlab.com/group/sub/project': { GITLAB_TOKEN: 'bot', HIVE_MIND_ROUTER_TOKEN: 'model-only' } }));
  const { router } = await acquire();
  assert.equal(router.token, 'model-only');
  assert.equal(router.githubMode, 'off');
  await assert.rejects(prepareDockerIsolationStart('solve', [gitlab], { ...options, env }), /does not match/);
  const { launchEnv } = await prepareDockerIsolationStart('solve', [gitlab], { ...options, env, routerToken: router.token });
  assert.equal(launchEnv.HIVE_MIND_ROUTER_TOKEN, router.token);
  assert.equal(launchEnv.GITLAB_TOKEN, 'bot');
});
