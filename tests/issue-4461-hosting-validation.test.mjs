/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runs, mergeability, pipelineRequest, viewRun } from '../src/lib/git-hosting/checks.mjs';
import { branchPushRepository, remoteRepositoryPath } from '../src/lib/git-hosting/push-repository.mjs';
import { OrganizationClient } from '../src/lib/git-hosting/organize.mjs';

test('push repository is unique, validated before normalization and read from a successful probe', async () => {
  const first = 'https://github.com/team/project.git';
  const command =
    result =>
    () =>
    async (parts, ...args) => {
      const cmd = String.raw(parts, ...args);
      if (cmd.includes('for-each-ref')) return result;
      return { code: 0, stdout: cmd.includes('--all') ? first + '\n' + first + '\n' : first };
    };
  for (const result of [
    { code: 1, stdout: '' },
    { code: 0, stdout: 'origin' },
    { code: 0, stdout: 'origin\nupstream' },
  ])
    assert.equal(await branchPushRepository({ $: command(result), branchName: 'work' }), null);
  for (const path of ['https://github.com/../project', 'https://github.com/team/nested/project', 'git@github.com:team/...', 'https://github.com:team/project', 'https://a\nb@github.com/team/project']) assert.equal(remoteRepositoryPath(path), null);
});

test('GitHub API fallback rejects duplicate IDs, wrong branches and stale runs', async () => {
  const row = { id: 7, head_sha: 'abc', head_branch: 'topic', conclusion: 'success' };
  let rows = [row];
  const provider = { name: 'github', path: () => '', client: { list: async () => rows } };
  const list = () => runs(provider, {}, { sha: 'abc', branch: 'topic' });
  assert.equal((await list())[0].databaseId, 7);
  for (rows of [[row, row], [{ ...row, id: 0 }], [{ ...row, head_sha: 'old' }], [{ ...row, head_branch: 'other' }]]) await assert.rejects(list);
});

test('a passed Bitbucket check cannot conceal a contradictory check', async () => {
  const passed = { type: 'git_mergeability_check', status: 'PASSED' };
  for (const extra of [{ ...passed, status: 'FAILED', reason: 'conflicts' }, passed, { type: 'policy', required: 'false', status: 'PASSED' }]) {
    const result = await mergeability({ route: () => '', client: { list: async () => [passed, extra] } }, {});
    assert.notEqual(result.mergeStateStatus, 'CLEAN');
  }
});

test('invalid pipeline and job identities prevent log access and retries', async () => {
  const requests = [];
  const provider = {
    name: 'bitbucket',
    bb: true,
    path: () => '/project',
    client: {
      list: async () => [{ uuid: '..' }],
      request: async (path, options) => {
        requests.push([path, options?.method]);
        return { build_number: 12, target: { type: 'pipeline_commit_target', commit: { hash: 'abc' } } };
      },
    },
  };
  await assert.rejects(() => viewRun(provider, {}, '13', { log: true }));
  await assert.rejects(() => pipelineRequest(provider, {}, ['actions', 'runs', '13', 'rerun'], null, 'POST'));
  await assert.rejects(() => pipelineRequest(provider, {}, ['actions', 'runs', '-', 'cancel'], null, 'POST'));
  assert.deepEqual(requests, [['/project/pipelines/13', undefined]]);
});

test('adapter sanitizes unknown command diagnostics', async () => {
  const canary = 'ghp_' + 'A'.repeat(36);
  const entry = fileURLToPath(new URL('../src/lib/git-hosting/adapter.mjs', import.meta.url));
  await assert.rejects(
    () => promisify(execFile)(process.execPath, [entry, 'github', 'team/project', canary, 'bad']),
    error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Unsupported/);
      assert.ok(!error.stderr.includes(canary));
      return true;
    }
  );
});

for (const provider of ['gitlab', 'bitbucket'])
  test(provider + ' organizer verifies permission, issue identity and resulting labels', async () => {
    const repository = { owner: 'team', repo: 'project', fullName: 'team/project' };
    const client = new OrganizationClient(repository, provider);
    let writes = 0;
    let row = { number: 2, state: 'OPEN', labels: [], url: provider === 'gitlab' ? 'https://gitlab.com/team/project/-/issues/2' : 'https://bitbucket.org/team/project/issues/2' };
    client.service = {
      name: provider,
      bb: provider === 'bitbucket',
      getRepository: async () => ({ permissions: { push: 'false' } }),
      saveIssue: async () => {
        writes++;
        return { ...row, labels: [{ name: 'bug' }] };
      },
      getIssue: async () => row,
    };
    const apply = () => client.updateIssue(2, { addLabels: [{ name: 'bug' }], removeLabels: [] }, { labels: [] });
    await assert.rejects(() => client.inspectRepository());
    await assert.rejects(apply);
    row = { ...row, number: 3, labels: [{ name: 'bug' }] };
    await assert.rejects(apply);
    row = { ...row, number: 2 };
    assert.equal((await apply()).number, 2);
    assert.equal(writes, 3);
  });

test('a job cannot override its native identity or refer to a different pipeline', async () => {
  for (const job of [
    { uuid: '1', id: '..' },
    { uuid: '1', pipeline: { build_number: 14 } },
    { uuid: '1', run_id: 9 },
  ]) {
    const p = { name: 'bitbucket', bb: true, path: () => '/project', client: { list: async () => [job], request: async () => '' } };
    await assert.rejects(() => viewRun(p, {}, '13', { log: true }), /identity/);
    await assert.rejects(() => pipelineRequest(p, {}, ['actions', 'runs', '13', 'jobs'], null, 'GET'), /identity/);
  }
});

test('a successful pipeline row with a partial result never becomes CI evidence', async () => {
  for (const name of ['github', 'gitlab', 'bitbucket']) {
    const row = name === 'github' ? { id: 1, head_sha: 'abc', conclusion: 'success' } : name === 'gitlab' ? { id: 1, sha: 'abc', status: 'success' } : { uuid: '{aaaaaaaa-bbbb-4444-8888-cccccccccccc}', target: { commit: { hash: 'abc' } }, state: { result: { name: 'SUCCESSFUL' } } };
    for (const extra of [{ error: 'unavailable' }, { errors: [{}] }, { truncated: true }]) {
      const provider = { name, bb: name === 'bitbucket', gl: name === 'gitlab', path: () => '', client: { list: async () => [{ ...row, ...extra }] } };
      await assert.rejects(runs(provider, {}, { sha: 'abc' }), /Incomplete pipeline/);
    }
  }
});
