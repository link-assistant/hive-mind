// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import test from 'node:test';
import { getProvider } from '../src/lib/git-hosting/index.mjs';
import { dispatch } from '../src/lib/git-hosting/commands.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';
import { forkRepositoryName, parseForkFullNameFromGhOutput } from '../src/lib/github/repositories/repository-names.mjs';
import { guardForkSession, FORK_FIELDS } from '../src/lib/github/repositories/fork-access.mjs';
import { findExistingPullRequestUrl, isPullRequestAlreadyExistsError } from '../src/lib/github/pulls/pr-idempotency.mjs';
import { buildBranchSubjectLinks, shouldPushDefaultBranchToFork } from '../src/lib/github/repositories/branch-divergence.mjs';
import { repositoryWriteAccess } from '../src/lib/github/repositories/write-access.mjs';
import { hostingEnvironment } from '../src/lib/git-hosting/hosts.mjs';

const response = data => new globalThis.Response(JSON.stringify(data));

test('fork setup uses the project returned by the selected host, including renamed and nested forks', async () => {
  for (const [provider, path, data] of [
    ['gitlab', 'dev/team/new.name', { path_with_namespace: 'dev/team/new.name', web_url: 'https://gitlab.com/dev/team/new.name' }],
    ['bitbucket', 'workspace/new-name', { full_name: 'workspace/new-name', links: { html: { href: 'https://bitbucket.org/workspace/new-name' } } }],
  ]) {
    const p = getProvider(provider, { env: {}, apiOnly: true, fetch: async () => response(data) });
    const created = await dispatch(p, ['repo', 'fork', 'upstream/old', '--clone=false']);
    withTarget({ provider }, () => {
      assert.equal(parseForkFullNameFromGhOutput(created), path);
      assert.equal(parseForkFullNameFromGhOutput('https://github.com/dev/wrong'), null);
      assert.equal(parseForkFullNameFromGhOutput('https://bitbucket.org/team/repo/issues/1'), null);
    });
  }
});

test('a similarly named GitLab subgroup does not give a user its default branch', () => {
  assert.equal(forkRepositoryName('dev/team', 'renamed', true), 'dev-team-renamed');
  const result = shouldPushDefaultBranchToFork({ currentUser: 'dev', forkedRepo: 'dev/team/renamed' });
  assert.equal(result.forkOwner, 'dev/team');
  assert.equal(result.shouldPush, false);
});

test('auto-fork distinguishes explicit lack of GitLab membership from unavailable permissions', async () => {
  const permissions = { project_access: null, group_access: null };
  const record = { path_with_namespace: 'team/tools/repo', permissions, forking_access_level: 'disabled' };
  const p = getProvider('gitlab', { apiOnly: true, env: {}, fetch: async () => response(record) });
  const read = async () => JSON.parse(await dispatch(p, ['api', 'repos/team/tools/repo']));
  assert.equal(repositoryWriteAccess((await read()).permissions, ''), false);
  assert.equal((await read()).allow_forking, false);
  permissions.group_access = { access_level: 30 };
  assert.equal(repositoryWriteAccess((await read()).permissions, ''), true);
  delete record.permissions;
  assert.equal(repositoryWriteAccess((await read()).permissions, ''), null);
});

test('a Bitbucket fork targets the configured workspace without changing the user or another host', async () => {
  const env = { BITBUCKET_FORK_WORKSPACE: 'my-forks' };
  const p = getProvider('bitbucket', {
    env,
    fetch: async (url, init) => {
      if (url.endsWith('/user')) return response({ nickname: 'alice' });
      if (init.method === 'GET') return response({ full_name: 'team/repo', fork_policy: 'no_forks' });
      assert.ok(url.endsWith('/repositories/team/repo/forks'));
      assert.deepEqual(JSON.parse(init.body), { name: 'team-repo', workspace: { slug: 'my-forks' } });
      return response({ full_name: 'my-forks/team-repo' });
    },
  });
  assert.equal((await p.getCurrentUser()).login, 'alice');
  assert.equal((await p.getRepository({ owner: 'team', repo: 'repo' })).allow_forking, false);
  assert.deepEqual(hostingEnvironment('gitlab', env), {});
  assert.deepEqual(hostingEnvironment('bitbucket', env), env);
  assert.equal(await dispatch(p, ['repo', 'fork', 'team/repo', '--fork-name', 'team-repo']), 'https://bitbucket.org/my-forks/team-repo');
  env.BITBUCKET_FORK_WORKSPACE = '../another';
  await assert.rejects(p.forkRepository({ owner: 'team', repo: 'repo' }), /workspace/);
});

test('Bitbucket requires write access to this source repository even when the nickname matches the workspace', async () => {
  await withTarget({ provider: 'bitbucket' }, async () => {
    const permissions = [{ repository: { full_name: 'dev/other' }, permission: 'admin' }];
    const p = getProvider('bitbucket', {
      env: {},
      fetch: async url => {
        if (url.endsWith('/pullrequests/3')) return response({ id: 3, state: 'OPEN', source: { repository: { full_name: 'dev/renamed' }, branch: { name: 'task' } } });
        assert.equal(new URL(url).pathname, '/2.0/user/workspaces/dev/permissions/repositories');
        assert.equal(new URL(url).searchParams.get('q'), 'repository.full_name="dev/renamed"');
        return response({ values: permissions });
      },
    });
    const check = async expected => {
      const data = JSON.parse(await dispatch(p, ['pr', 'view', '3', '--json', FORK_FIELDS], 'team/repo'));
      const argv = {};
      let notice;
      const allowed = await guardForkSession({
        owner: 'team',
        repo: 'repo',
        prNumber: 3,
        argv,
        data,
        $: async () => ({ code: 0, stdout: 'dev' }),
        log: async () => {},
        safeExit: async () => {},
        reportStop: async event => {
          notice = event.body;
        },
      });
      assert.equal(allowed, expected);
      assert.equal(data.maintainerCanModify, expected);
      if (allowed) assert.equal(argv.outsideFork, true);
      else assert.match(notice, /Bitbucket/);
    };
    await check(false);
    permissions.push({ repository: { full_name: 'dev/renamed' }, permission: 'write' });
    await check(true);
    assert.equal(shouldPushDefaultBranchToFork({ currentUser: 'dev', forkedRepo: 'dev/renamed' }).shouldPush, false);
  });
});

test('GitLab recognizes direct write permission on the fork even without maintainer collaboration', async () => {
  const p = getProvider('gitlab', { apiOnly: true, env: {}, fetch: async url => response(url.endsWith('/projects/17') ? { path_with_namespace: 'dev/team/new', permissions: { group_access: { access_level: 30 } } } : { iid: 3, state: 'opened', source_project_id: 17, target_project_id: 19, allow_collaboration: false }) });
  const row = JSON.parse(await dispatch(p, ['pr', 'view', '3', '--json', FORK_FIELDS], 'team/repo'));
  assert.equal(row.headRepositoryOwner.login, 'dev/team');
  assert.equal(row.maintainerCanModify, true);
});

test('duplicate merge request recovery uses the complete source path and keeps API error bodies private', async () => {
  await withTarget({ provider: 'gitlab' }, async () => {
    const url = 'https://gitlab.com/group/repo/-/merge_requests/3';
    const p = getProvider('gitlab', { apiOnly: true, env: {}, fetch: async () => new globalThis.Response(JSON.stringify({ message: ['Another open merge request already exists for this source branch: private data'] }), { status: 409 }) });
    await assert.rejects(p.client.request('projects/1/merge_requests', { method: 'POST' }), error => isPullRequestAlreadyExistsError(error) && !error.message.includes('private data'));
    const recovered = await findExistingPullRequestUrl({
      owner: 'group',
      repo: 'repo',
      headRef: 'dev/team/new:task',
      execGh: async cmd => {
        assert.match(cmd, /--head dev\/team\/new:task /);
        return { stdout: JSON.stringify([{ url, number: 3, state: 'OPEN', headRefName: 'task', headRepository: { nameWithOwner: 'dev/team/new' } }]) };
      },
    });
    assert.equal(recovered, url);
  });
});

test('fork diagnostics link to the selected host branch and latest pipeline', async () => {
  const { checkForkActions } = await import('../src/lib/github/solve/preparation.mjs');
  for (const [provider, forkedRepo, root, path] of [
    ['gitlab', 'dev/team/new', 'https://gitlab.com/dev/team/new', '/-/tree/'],
    ['bitbucket', 'mine/new', 'https://bitbucket.org/mine/new', '/src/'],
  ]) {
    await withTarget({ provider }, async () => {
      const branchName = 'task';
      const links = buildBranchSubjectLinks({ owner: 'group', repo: 'repo', forkedRepo, branchName });
      assert.equal(links.branchUrl, root + path + branchName);
      const url = root + (provider === 'gitlab' ? '/-/pipelines/4' : '/pipelines/results/4');
      const $ =
        () =>
        (parts, ...values) => {
          assert.equal(String.raw(parts, ...values), 'gh run list --repo ' + forkedRepo + ' --branch task --limit 1 --json url');
          return { code: 0, stdout: JSON.stringify([{ url }]) };
        };
      assert.equal(await checkForkActions({ argv: { fork: true }, forkedRepo, branchName, log: async () => {}, formatAligned: String, $ }), url);
    });
  }
});

test('a removed source repository cannot fall back to writing the upstream branch', async () => {
  for (const [provider, data] of [
    ['gitlab', { iid: 3, source_project_id: null, target_project_id: 1 }],
    ['bitbucket', { id: 3, source: { repository: null } }],
  ]) {
    const p = getProvider(provider, { apiOnly: true, env: {}, fetch: async () => response(data) });
    await assert.rejects(dispatch(p, ['pr', 'view', '3', '--json', FORK_FIELDS], 'team/repo'), /source repository/);
    assert.equal(JSON.parse(await dispatch(p, ['pr', 'view', '3', '--json', 'number'], 'team/repo')).number, 3);
  }
});
