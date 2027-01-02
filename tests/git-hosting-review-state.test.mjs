// @hive-mind-test-suite default
import test from 'node:test';
import assert from 'node:assert/strict';
import { getProvider } from '../src/lib/git-hosting/index.mjs';
import { dispatch } from '../src/lib/git-hosting/commands.mjs';

const response = data => new globalThis.Response(JSON.stringify(data));
const project = 'team/tools/project';

for (const prefix of ['[Draft]', '(Draft)', 'Draft:']) {
  test(`GitLab pr ready removes ${prefix} and editing a draft preserves its state`, async () => {
    let title = prefix + ' Change';
    const p = getProvider('gitlab', {
      apiOnly: true,
      env: {},
      fetch: async (url, options) => {
        assert.match(url, /team%2Ftools%2Fproject\/merge_requests\/13$/);
        if (options.method === 'PUT') title = JSON.parse(options.body).title;
        return response({ iid: 13, web_url: 'https://gitlab.com/' + project + '/-/merge_requests/13', state: 'opened', title, draft: title !== 'Change' });
      },
    });
    await dispatch(p, ['pr', 'ready', '13'], project);
    assert.equal(title, 'Change');
    await dispatch(p, ['pr', 'ready', '13', '--undo'], project);
    assert.equal(title, 'Draft: Change');
    await dispatch(p, ['pr', 'edit', '13', '--title', 'Revised'], project);
    assert.equal(title, 'Draft: Revised');
  });
}

test('GitLab distinguishes approval requirements from merge conflicts', async () => {
  let detailed = 'not_approved';
  const p = getProvider('gitlab', { apiOnly: true, env: {}, fetch: async () => response({ iid: 13, state: 'opened', merge_status: 'cannot_be_merged', detailed_merge_status: detailed }) });
  const state = async () => JSON.parse(await dispatch(p, ['pr', 'view', '13', '--json', 'mergeStateStatus'], project)).mergeStateStatus;
  assert.equal(await state(), 'BLOCKED');
  detailed = 'conflict';
  assert.equal(await state(), 'DIRTY');
});

for (const action of [['view', '13'], ['list']]) {
  test(`Bitbucket pr ${action[0]} respects blocking checks on subsequent pages`, async () => {
    const row = { id: 13, state: 'OPEN' };
    const p = getProvider('bitbucket', {
      env: {},
      fetch: async url => {
        const path = new URL(url).pathname;
        if (path.endsWith('/13')) return response(row);
        if (path.endsWith('/pullrequests')) return response({ values: [row] });
        assert.ok(path.endsWith('/13/mergeability/checks'));
        if (url.endsWith('?page=2')) return response({ values: [{ blocking: true, status: 'FAILED' }] });
        return response({ values: [{ type: 'git_mergeability_check', status: 'PASSED' }], next: url.split('?')[0] + '?page=2' });
      },
    });
    const data = JSON.parse(await dispatch(p, ['pr', ...action, '--json', 'mergeStateStatus'], 'team/project'));
    assert.equal([data].flat()[0].mergeStateStatus, 'BLOCKED');
  });
}
