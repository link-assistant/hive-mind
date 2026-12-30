/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { api } from '../src/lib/git-hosting/api.mjs';

for (const name of ['gitlab', 'bitbucket']) {
  const makeProvider = () => {
    const writes = [];
    const p = {
      name,
      gl: name === 'gitlab',
      bb: name === 'bitbucket',
      path: () => 'repo',
      route: () => 'repo/pulls/1',
      getPullRequest: async () => ({ number: 1, state: 'OPEN' }),
      mergePullRequest: async args => writes.push(args),
      addComment: async args => writes.push(args),
      comments: async () => [
        { id: 7, body: 'other' },
        { id: 8, body: 'answer' },
      ],
      commentsRoute: () => 'notes',
      client: {
        request: async (path, opts = {}) => {
          if (opts.method && opts.method !== 'GET') return writes.push({ path, ...opts });
          assert.equal(path, 'notes/8');
          return { id: 8, body: 'answer' };
        },
      },
    };
    return { p, writes };
  };
  const root = 'repos/team/app/pulls/1';
  test(name + ' merge status probes never merge or mutate the target', async () => {
    const { p, writes } = makeProvider();
    await assert.rejects(api(p, root + '/merge'), /merged/i);
    p.getPullRequest = async () => ({ number: 1, state: 'MERGED' });
    assert.equal(await api(p, root + '/merge'), null);
    for (const method of ['POST', 'DELETE', 'PATCH']) await assert.rejects(api(p, root + '/merge', { method }));
    await assert.rejects(api(p, 'repos/team/app/issues/1/merge', { method: 'PUT' }));
    await assert.rejects(api(p, root + '/merge/extra', { method: 'PUT' }));
    await assert.rejects(api(p, 'repos/team/app/contents/file', { method: 'DELETE', body: { content: 'AA==' } }));
    assert.equal(writes.length, 0);
    await api(p, root + '/merge', { method: 'PUT', body: { sha: 'checked', merge_method: 'squash' } });
    assert.deepEqual(writes, [{ owner: 'team', repo: 'app', type: 'pull', number: '1', method: 'squash', sha: 'checked' }]);
  });
  test(name + ' comment readback is scoped to one ID and wrong methods cannot create replies', async () => {
    const { p, writes } = makeProvider();
    assert.equal((await api(p, root + '/conversation/8')).id, 8);
    for (const [method, suffix] of [
      ['PATCH', ''],
      ['DELETE', ''],
      ['POST', '/8'],
      ['PATCH', '/bad'],
      ['PATCH', '/8/more'],
    ]) {
      await assert.rejects(api(p, root + '/conversation' + suffix, { method, body: { body: 'text' } }));
    }
    p.client.request = async () => ({ id: 9, body: 'answer' });
    await assert.rejects(api(p, root + '/conversation/8'));
    assert.deepEqual(writes, []);
  });
}

test('provider shims keep issue creation and never promote an issue command to a PR mutation', async () => {
  const { dispatch } = await import('../src/lib/git-hosting/commands.mjs');
  for (const name of ['github', 'gitlab', 'bitbucket']) {
    const writes = [];
    const save = async target => {
      writes.push(target);
      return { number: 1, state: 'OPEN' };
    };
    const p = { name, path: () => 'repo', route: () => 'repo', isProviderUrl: () => false, saveIssue: save, savePull: save, mergePullRequest: save };
    for (const operation of ['merge', 'ready']) await assert.rejects(dispatch(p, ['issue', operation, '1', '--repo', 'team/app']));
    assert.equal(writes.length, 0);
    if (name !== 'github') {
      await api(p, 'repos/team/app/issues', { method: 'POST', body: { title: 'test title' } });
      assert.equal(writes[0].title, 'test title');
      assert.equal(writes[0].type, 'issue');
      await assert.rejects(api(p, 'repos/team/app/issues', { method: 'PATCH', body: { title: 'no target' } }));
      assert.equal(writes.length, 1);
    }
  }
});
