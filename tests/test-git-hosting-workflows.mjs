// @hive-mind-test-suite default
import test from 'node:test';
import assert from 'node:assert/strict';
import { getProvider, parseUrl } from '../src/lib/git-hosting/index.mjs';
import { withTarget, conversationPath, issueUrlFor, pullUrlFor } from '../src/lib/git-hosting/context.mjs';
import { dispatch } from '../src/lib/git-hosting/commands.mjs';
import { routeRunner } from '../src/lib/git-hosting/routing.mjs';
import { validateTelegramGitHubUrl } from '../src/lib/telegram/url-validation.mjs';
import { commandParser } from '../src/x-bot/lib/commands.mjs';
import { parseFixRepository } from '../src/lib/cli/fix/args.mjs';
import { buildGitAuthConfigEnv, ensureAuthenticatedGitTransport } from '../src/lib/github/repositories/git-auth-transport.mjs';

const gl = 'https://gitlab.com/team/tools/project';
const bb = 'https://bitbucket.org/team/project';
const issue = gl + '/-/issues/13';
const pull = bb + '/pull-requests/13';
const target = { owner: 'team/tools', repo: 'project', number: 13 };
const response = data => new globalThis.Response(JSON.stringify(data));
const missing = async () => {
  throw Object.assign(new Error('missing'), { code: 'ENOENT' });
};

test('Telegram, fix and X retain the provider, including nested groups, while isolating allowlists', () => {
  const x = (url, allowed) => commandParser({ X_BOT_USERNAME: 'robot', X_ALLOWED_REPOS: allowed })({ author_id: '42', text: `@robot solve ${url}` });
  for (const [repo, path] of [
    [gl, '/-/merge_requests/13'],
    [gl, '/-/issues/13'],
    [bb, '/issues/13'],
    [bb, '/pull-requests/13'],
  ]) {
    const link = repo + path;
    assert.equal(parseFixRepository(repo + '.git').url, repo);
    assert.equal(validateTelegramGitHubUrl(link).parsed.canonical, link);
    assert.equal(x(link, repo.slice(8)), link);
    assert.equal(x(link, 'team/project'), null);
    assert.equal(x(link + '?x=3#comment', undefined), link);
  }
  assert.equal(parseUrl(bb + '/issues/13/the-title').canonical, bb + '/issues/13');
  for (const url of [gl + '/../other/-/issues/13', gl + '/-/issues/13/more', gl + '/-/issues/0', gl + '/-/issues/-1', gl + '/-/issues/1e9', bb + '/issues/1/%2e%2e', bb + '/pull/4', 'https://bitbucket.org.evil.example/team/project/issues/1', 'https://gitlab.com@evil.example/team/project/-/issues/1']) {
    assert.equal(x(url), null);
    assert.equal(parseUrl(url).valid, false, url);
  }
});

test('overlapping bot requests route by host, even with identical issue and MR numbers', async () => {
  const routed = routeRunner(async (file, args) => ({ file, args }));
  const tasks = [issue, pull].map(url =>
    withTarget(url, async () => {
      await Promise.resolve();
      const { owner, repo, provider } = parseUrl(url);
      // github-retry-ok: mocked runner only records argument routing
      const result = await routed('gh', ['pr', 'view', '13']);
      assert.equal(result.args[1], provider);
      assert.equal(result.args[2], owner + '/' + repo);
      assert.notEqual(conversationPath(owner, repo, 13, 'issue'), conversationPath(owner, repo, 13, 'pr'));
      assert.equal(url === issue ? issueUrlFor(owner, repo, 13) : pullUrlFor(owner, repo, 13), url);
      assert.equal((await routed('git', ['status'])).file, 'git');
    })
  );
  await Promise.all(tasks);
  // github-retry-ok: mocked runner only records argument routing
  assert.equal((await routed('gh', ['auth', 'status'])).file, 'gh');
  assert.equal(conversationPath('team', 'project', 13, 'pr'), 'repos/team/project/issues/13/comments');
});

test('glab is preferred and receives structured JSON on stdin', async () => {
  const calls = [];
  const provider = getProvider('gitlab', {
    env: { GITLAB_TOKEN: 'secret' },
    run: async (file, args, input) => {
      calls.push({ file, args, input });
      return JSON.stringify({ iid: 13, state: 'opened', web_url: gl + '/-/merge_requests/13' });
    },
    fetch: () => assert.fail('unexpected fallback'),
  });
  const result = await dispatch(provider, ['pr', 'create', '--repo', 'team/tools/project', '--head', 'solve', '--base', 'main', '--title', 'test', '--body', 'Closes #13', '--draft']);
  assert.equal(result, gl + '/-/merge_requests/13');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'glab');
  assert.equal(calls[0].args[1], 'projects/team%2Ftools%2Fproject/merge_requests');
  assert(!calls[0].args.join(' ').includes('secret'));
  assert.deepEqual(JSON.parse(calls[0].input), { title: 'Draft: test', description: 'Closes #13', source_branch: 'solve', target_branch: 'main' });
});

test('missing CLI or unknown option uses authenticated REST without replaying ambiguous writes', async () => {
  for (const run of [
    missing,
    async () => {
      throw Object.assign(new Error(), { stderr: 'unknown flag: --input' });
    },
  ]) {
    const provider = getProvider('gitlab', {
      run,
      env: { GH_TOKEN: 'wrong', GITLAB_TOKEN: 'right' },
      fetch: async (url, init) => {
        assert.equal(init.redirect, 'error');
        assert.equal(init.headers.Authorization, 'Bearer right');
        assert.equal(url, 'https://gitlab.com/api/v4/projects/team%2Ftools%2Fproject/issues/13');
        return response({ iid: 13, id: 4242, state: 'opened', description: 'details' });
      },
    });
    const result = await provider.getIssue(target);
    assert.equal(result.number, 13);
    assert.equal(result.url, issue);
    assert.equal(result.body, 'details');
    assert.equal(result.state, 'OPEN');
  }
  const provider = getProvider('gitlab', {
    run: async () => {
      throw new Error('HTTP 503');
    },
    fetch: () => assert.fail('replayed request'),
  });
  await assert.rejects(provider.createIssue({ ...target, number: undefined }), /503/);
});

test('fallback for GitHub if gh is unavailable and native failures remain visible', async () => {
  const calls = [];
  const runner = routeRunner(async (file, args) => {
    calls.push({ file, args });
    if (file === 'gh') return missing();
    return { code: 0 };
  });
  // github-retry-ok: mocked runner only records argument routing
  await runner('gh', ['issue', 'view', '1']);
  assert.equal(calls[1].args[1], 'github');
  const native = routeRunner(async () => ({ code: 1, stderr: 'HTTP 403' }));
  // github-retry-ok: mocked runner only records argument routing
  assert.equal((await native('gh', ['pr', 'create'])).code, 1);
  const github = getProvider('github', {
    run: missing,
    env: { GH_TOKEN: 'abc' },
    fetch: async (url, init) => {
      assert.equal(url, 'https://api.github.com/repos/team/project/issues/13');
      assert.equal(init.headers.Authorization, 'Bearer abc');
      return response({ number: 13, state: 'open' });
    },
  });
  assert.equal((await github.getIssue({ ...target, owner: 'team' })).number, 13);
});

test('Bitbucket comments, pull request selection and pipeline status use their own endpoints', async () => {
  const calls = [];
  const provider = getProvider('bitbucket', {
    env: { BITBUCKET_API_TOKEN: 'pass', BITBUCKET_EMAIL: 'account' },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(path);
      assert.equal(init.headers.Authorization, 'Basic ' + Buffer.from('account:pass').toString('base64'));
      if (path.endsWith('/comments/8')) {
        assert.equal(init.method, 'PUT');
        assert.deepEqual(JSON.parse(init.body), { content: { raw: 'updated' } });
        return response({ id: 8, content: { raw: 'updated' } });
      }
      if (path.endsWith('/pipelines')) return response({ values: [{ build_number: 2, state: { name: 'COMPLETED', result: { name: 'SUCCESSFUL' } }, target: { commit: { hash: 'abc' } } }] });
      return response({
        values: [
          { id: 13, state: 'OPEN', description: 'Closes #13', source: { branch: { name: 'work' } } },
          { id: 44, state: 'OPEN', description: 'Closes #44' },
        ],
      });
    },
  });
  const updated = await dispatch(provider, ['api', 'repos/team/project/pulls/13/conversation/8', '-X', 'PATCH', '-f', 'body=updated']);
  assert.equal(JSON.parse(updated).body, 'updated');
  assert.match(calls[0], /pullrequests\/13\/comments\/8$/);
  const rows = JSON.parse(await dispatch(provider, ['pr', 'list', '--search', 'linked:issue-13', '-R', 'team/project']));
  assert.deepEqual(
    rows.map(row => row.number),
    [13]
  );
  assert.equal(rows[0].headRefName, 'work');
  const [page] = JSON.parse(await dispatch(provider, ['api', 'repos/team/project/actions/runs?head_sha=abc', '--paginate', '--slurp']));
  assert.equal(page.workflow_runs[0].conclusion, 'success');
});

test('pagination cannot forward a token to a foreign origin', async () => {
  let count = 0;
  const provider = getProvider('bitbucket', {
    fetch: async () => {
      count++;
      return response({ values: [{ id: count, state: 'new' }], next: count === 1 ? 'https://api.bitbucket.org/2.0/repositories/team/project/issues?page=2' : 'https://example.net/' });
    },
  });
  await assert.rejects(provider.listIssues({ owner: 'team', repo: 'project' }), /foreign/);
  assert.equal(count, 2);
});
test('git authentication uses an ephemeral host-scoped header', async () => {
  const env = { GITLAB_TOKEN: 'gl', GH_TOKEN: 'gh' };
  await withTarget(issue, () => ensureAuthenticatedGitTransport({ env }));
  const expected = buildGitAuthConfigEnv({ token: 'gl', gitUser: 'oauth2', hosts: ['gitlab.com'] });
  assert.equal(env.GIT_CONFIG_VALUE_0, expected.GIT_CONFIG_VALUE_0);
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://gitlab.com/.extraheader');
});

test('session recovery rejects links to the same project on other hosts', async () => {
  const { findSessionPullRequestUrlInText } = await import('../src/lib/github/pulls/session-own-pr.mjs');
  const { parseIssueUrlContext } = await import('../src/lib/sessions/live-pr-link.mjs');
  const { extractClosingIssueReferences } = await import('../src/lib/github/linking.mjs');
  for (const [link, pr] of [
    [bb + '/issues/13', pull],
    [issue, gl + '/-/merge_requests/8'],
  ]) {
    const ctx = parseIssueUrlContext('Issue: ' + link);
    assert.equal(findSessionPullRequestUrlInText('PR URL: https://github.com/team/project/pull/13\nPR URL: ' + pr, ctx), pr);
    const refs = withTarget(ctx, () => extractClosingIssueReferences('Fixes https://github.com/team/project/issues/13\nCloses ' + link));
    assert.deepEqual(refs, [{ owner: ctx.owner, repo: ctx.repo, number: '13' }]);
  }
});

test('tool environments and publication are scoped to one host', async () => {
  const { prepareToolGhAuth } = await import('../src/lib/github/auth/tool-env-gh-auth.mjs');
  const env = { GITLAB_TOKEN: 'gitlab', BITBUCKET_TOKEN: 'bitbucket', GH_TOKEN: 'github' };
  const run = () => assert.fail('unexpected gh auth check');
  assert.deepEqual(await withTarget(issue, () => prepareToolGhAuth({ env, run })), { GITLAB_TOKEN: 'gitlab' });
  assert.deepEqual(await withTarget(pull, () => prepareToolGhAuth({ env, run })), { BITBUCKET_TOKEN: 'bitbucket' });
  const p = getProvider('bitbucket', {
    fetch: async (url, { body }) => {
      assert.equal(url, 'https://api.bitbucket.org/2.0/snippets');
      assert.equal(body.get('is_private'), 'true');
      assert.equal(await body.get('file').text(), 'sanitized');
      return response({ id: 's', links: { html: { href: 'https://bitbucket.org/snippets/team/s' } } });
    },
  });
  assert.equal((await p.createGist({ filename: 'log', content: 'sanitized' })).url, 'https://bitbucket.org/snippets/team/s');
});

test('GitLab hierarchy distinguishes local issue numbers from global IDs and blockers', async () => {
  const { hierarchy, attachChild, reopenEvents } = await import('../src/lib/git-hosting/hierarchy.mjs');
  let linked = false;
  const p = getProvider('gitlab', {
    run: missing,
    fetch: async (url, { body }) => {
      if (new URL(url).pathname.endsWith('/resource_state_events')) return response([{ state: 'reopened', created_at: '2026-03-10', user: { username: 'person' } }]);
      assert.equal(url, 'https://gitlab.com/api/graphql');
      const { query, variables } = JSON.parse(body);
      if (query.startsWith('mutation')) {
        assert.deepEqual(variables, { id: 'gid://gitlab/WorkItem/123', child: 'gid://gitlab/WorkItem/234' });
        linked = true;
        return response({ data: { workItemUpdate: { errors: [], workItem: { id: variables.id } } } });
      }
      assert.equal(variables.iid, '13');
      const children = { nodes: [{ id: 'gid://gitlab/WorkItem/200', iid: '14', state: 'OPEN', project: { fullPath: 'team/tools/project' } }, ...(linked ? [{ id: 'gid://gitlab/WorkItem/234', iid: '15', state: 'OPEN', project: { fullPath: 'team/tools/project' } }] : [])], pageInfo: { hasNextPage: false } };
      return response({ data: { namespace: { workItem: { id: 'gid://gitlab/WorkItem/123', features: { hierarchy: { children } } } } } });
    },
  });
  const result = await hierarchy(p, target);
  assert.equal(result.children[0].number, 14);
  assert.equal(result.children[0].owner, 'team/tools');
  await attachChild(p, target, 234);
  assert.equal((await reopenEvents(p, target))[0].actor.login, 'person');
});

test('organizer limits writes to labels or Bitbucket component and kind', async () => {
  const { createOrganizationGitHubClient } = await import('../src/lib/github/organize/index.mjs');
  for (const repositoryUrl of [gl, bb]) {
    const client = createOrganizationGitHubClient({
      repositoryUrl,
      transport: {
        run: missing,
        fetch: async (url, { method, body }) => {
          if (method === 'GET') return response(repositoryUrl === gl ? { iid: 13, web_url: gl + '/-/issues/13', labels: ['bug'], state: 'opened' } : { id: 13, links: { html: { href: bb + '/issues/13' } }, component: { name: 'bug', id: 1 }, kind: 'task', state: 'open' });
          assert.equal(method, 'PUT');
          const payload = JSON.parse(body);
          assert.deepEqual(payload, repositoryUrl === gl ? { labels: 'bug' } : { component: { name: 'bug', id: 1 }, kind: 'task' });
          return response(repositoryUrl === gl ? { id: 42, iid: 13, web_url: issue, state: 'opened' } : { id: 13, links: { html: { href: bb + '/issues/13' } }, state: 'open' });
        },
      },
    });
    await client.updateIssue(13, { addLabels: [{ name: 'bug', id: 1 }], removeLabels: [], type: repositoryUrl === bb ? { to: 'task' } : null }, { labels: [] });
  }
});

test('Bitbucket ready labels must belong to the authenticated account', async () => {
  const notes = [{ id: 2, user: { uuid: 'other' }, content: { raw: 'Hive Mind labels: ["ready"]' } }];
  const p = getProvider('bitbucket', {
    fetch: async (url, { method, body }) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/user')) return response({ uuid: 'self' });
      if (path.endsWith('/pullrequests')) return response({ values: [{ id: 13, state: 'OPEN', description: 'Hive Mind labels: ["ready"]' }] });
      assert.match(path, /pullrequests\/13\/comments(?:\/3)?$/);
      if (method === 'GET') return response({ values: notes });
      assert.equal(method, notes.length === 1 ? 'POST' : 'PUT');
      notes[1] = { ...JSON.parse(body), id: 3, user: { uuid: 'self' } };
      return response(notes[1]);
    },
  });
  const list = () => p.listPullRequests({ owner: 'team', repo: 'project', label: 'ready' });
  assert.equal((await list()).length, 0);
  await dispatch(p, ['pr', 'edit', '13', '--add-label', 'ready'], 'team/project');
  assert.equal((await list())[0].number, 13);
  await dispatch(p, ['pr', 'edit', '13', '--remove-label', 'ready'], 'team/project');
  assert.equal((await list()).length, 0);
});

test('Bitbucket merge checks require a successful Git check and respect blocking policies', async () => {
  let values = [];
  const p = getProvider('bitbucket', { fetch: async url => response(new URL(url).pathname.endsWith('/checks') ? { values } : { state: 'OPEN', id: 13 }) });
  const status = async () => JSON.parse(await dispatch(p, ['pr', 'view', '13', '--json', 'mergeStateStatus'], 'team/project')).mergeStateStatus;
  assert.equal(await status(), 'UNKNOWN');
  values = [{ type: 'git_mergeability_check', status: 'PASSED' }];
  assert.equal(await status(), 'CLEAN');
  values.push({ blocking: true, status: 'FAILED' });
  assert.equal(await status(), 'BLOCKED');
});

test('Bitbucket diff redirects are confined to the API origin', async () => {
  let location = 'https://api.bitbucket.org/2.0/repositories/team/project/diff/abc..def';
  const p = getProvider('bitbucket', {
    fetch: async url => {
      if (url.endsWith('/diff')) return new globalThis.Response(null, { status: 302, headers: { location } });
      assert.match(url, /\/diff\/abc\.\.def$/);
      return new globalThis.Response('diff contents');
    },
  });
  const diff = () => dispatch(p, ['pr', 'diff', '13'], 'team/project');
  assert.equal(await diff(), 'diff contents');
  location = 'https://example.net/';
  await assert.rejects(diff(), /foreign/);
});

test('GitLab review requests use the local MR number and project namespace', async () => {
  assert.equal(parseUrl(gl + '/-/work_items/13').canonical, issue);
  const p = getProvider('gitlab', {
    run: missing,
    fetch: async (url, { body }) => {
      assert.equal(url, 'https://gitlab.com/api/graphql');
      assert.deepEqual(JSON.parse(body).variables, { path: 'team/tools/project', iid: '13' });
      return response({ data: { mergeRequestRequestChanges: { mergeRequest: { id: 'gid://gitlab/MergeRequest/123' }, errors: [] } } });
    },
  });
  await dispatch(p, ['pr', 'review', '13', '--request-changes'], 'team/tools/project');
});

test('merge prerequisites and session listings keep nested namespaces and independent numbers', async () => {
  const { findMergePrerequisiteDeclarations, checkReferenceState } = await import('../src/lib/github/merge/merge-prerequisites.mjs');
  const { listSolutionDrafts } = await import('../src/lib/github/pulls/list-solution-drafts.mjs');
  const { extractPartialIssueMentions } = await import('../src/lib/github/linking.mjs');
  await withTarget(issue, async () => {
    const [dependency] = findMergePrerequisiteDeclarations('Depends on ' + gl + '/-/merge_requests/13', { ...target, selfNumbers: [15, 13] });
    const result = await checkReferenceState(dependency.references[0], (parts, ...values) => {
      assert.equal(String.raw(parts, ...values), 'gh api repos/team/tools/project/pulls/13');
      return { code: 0, stdout: '{"state":"closed","merged_at":null}' };
    });
    assert.equal(result.resolved, false);
    assert.deepEqual([...extractPartialIssueMentions('Part of ' + issue, target.owner, target.repo)], [13]);
    const logs = [];
    await listSolutionDrafts(
      { completed: [issue] },
      line => logs.push(line),
      async (owner, repo, numbers) => {
        assert.deepEqual([owner, repo, numbers], ['team/tools', 'project', [13]]);
        return { 13: { linkedPRs: [{ number: 15, state: 'MERGED', url: gl + '/-/merge_requests/15' }] } };
      }
    );
    assert.match(logs.at(-1), /15 \(merged\)/);
  });
});

test('GitLab fork MRs are created in the source project and target the upstream project ID', async () => {
  const p = getProvider('gitlab', {
    run: missing,
    fetch: async (url, { method, body }) => {
      if (method === 'GET') return response({ id: 42, path_with_namespace: 'team/tools/project' });
      assert.equal(url, 'https://gitlab.com/api/v4/projects/forker%2Fteam-tools-project/merge_requests');
      assert.equal(JSON.parse(body).target_project_id, 42);
      return response({ iid: 13, state: 'opened', web_url: gl + '/-/merge_requests/13' });
    },
  });
  await dispatch(p, ['pr', 'create', '--repo', 'team/tools/project', '--head', 'forker:task', '--base', 'main', '--fork-project', 'forker/team-tools-project']);
});

test('Hive project mode maps GitLab board columns and Bitbucket milestones to open issues', async () => {
  const gitlab = getProvider('gitlab', {
    run: missing,
    fetch: async url => {
      if (url.endsWith('/boards/2')) return response({ lists: [{ label: { name: 'Ready' } }] });
      assert.equal(new URL(url).searchParams.get('labels'), 'Ready');
      return response([{ iid: 13, state: 'opened' }]);
    },
  });
  const project = { ...target, projectOwner: target.owner, number: 2, status: 'Ready' };
  assert.equal((await gitlab.projectIssues(project))[0].url, issue);
  await assert.rejects(gitlab.projectIssues({ ...project, status: 'Unknown' }), /No matching/);
  const bitbucket = getProvider('bitbucket', {
    fetch: async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/user')) return response({ uuid: 'self' });
      if (path.endsWith('/comments')) return response({ values: [] });
      return response({ values: [1, 2].map(id => ({ id, state: 'open', component: { name: 'Ready' }, milestone: { id } })) });
    },
  });
  const matches = await bitbucket.projectIssues({ ...project, owner: 'team', projectOwner: 'team' });
  assert.deepEqual(
    matches.map(row => row.number),
    [2]
  );
});

test('GitHub API search and paginated Projects fallback preserve repository and status', async () => {
  const github = getProvider('github', {
    run: missing,
    fetch: async (url, { body }) => {
      if (url.includes('/search/issues?')) return response({ items: [{ state: 'open', number: 13, repository_url: 'https://api.github.com/repos/team/project' }] });
      if (url.endsWith('/users/team')) return response({ type: 'Organization' });
      assert.equal(url, 'https://api.github.com/graphql');
      const { after } = JSON.parse(body).variables;
      const items = { nodes: [{ fieldValueByName: { name: after ? 'Ready' : 'Other' }, content: { number: after ? 14 : 13 } }], pageInfo: { hasNextPage: !after, endCursor: 'next' } };
      return response({ data: { organization: { projectV2: { items } } } });
    },
  });
  const [row] = JSON.parse(await dispatch(github, ['search', 'issues', 'org:team is:open']));
  assert.equal(row.repository.nameWithOwner, 'team/project');
  const items = await github.projectIssues({ projectOwner: 'team', number: 12, status: 'Ready' });
  assert.deepEqual(
    items.map(item => item.number),
    [14]
  );
});

test('Telegram terminal visibility uses the host of each tracked URL', async () => {
  const { resolveTerminalWatchRepository } = await import('../src/lib/telegram/commands/telegram-terminal-watch-command.mjs');
  const { currentHost } = await import('../src/lib/git-hosting/context.mjs');
  const visible = async url =>
    resolveTerminalWatchRepository({
      statusResult: { command: 'solve ' + url },
      parseGitHubUrl: parseUrl,
      detectRepositoryVisibility: async () => {
        await Promise.resolve();
        return { isPublic: currentHost().name === 'github' };
      },
    });
  const result = await Promise.all([visible(issue), visible(pull), visible('https://github.com/team/project/issues/13')]);
  assert.deepEqual(
    result.map(row => row.repoVisibility.isPublic),
    [false, false, true]
  );
});

test('Hive sees open children as well as native GitLab blockers', async () => {
  const { createIssueRelationsFetcher } = await import('../src/lib/github/hive/issue-relations.mjs');
  const p = getProvider('gitlab', {
    run: missing,
    fetch: async url => {
      if (url.endsWith('graphql')) return response({ data: { namespace: { workItem: { id: 'gid://gitlab/WorkItem/123', features: { hierarchy: { children: { nodes: [{ id: 'gid://gitlab/WorkItem/200', iid: '14', state: 'OPENED', webUrl: gl + '/-/work_items/14', project: { fullPath: 'team/tools/project' } }], pageInfo: { hasNextPage: false } } } } } } } });
      if (url.includes('/links?')) return response([{ link_type: 'is_blocked_by', state: 'opened', web_url: gl + '/-/issues/15' }]);
      assert.ok(url.endsWith('/issues/13'));
      return response({ iid: 13, state: 'opened', web_url: issue });
    },
  });
  const fetchRelations = createIssueRelationsFetcher({ provider: p });
  const relations = await withTarget(issue, () => fetchRelations([issue]));
  const [record] = relations.values();
  assert.deepEqual(record.subIssues, [{ state: 'OPEN', url: gl + '/-/issues/14' }]);
  assert.deepEqual(record.blockedBy, [{ state: 'OPEN', url: gl + '/-/issues/15' }]);
});

test('Review feedback keeps native thread IDs, bot signals and explicit edits separate', async () => {
  const { fetchUnresolvedReviewThreads, buildUnresolvedReviewThreadLines } = await import('../src/lib/github/reviews/review-threads.mjs');
  const { fetchReviewBotActivity } = await import('../src/lib/github/reviews/review-bots.mjs');
  const { fetchContentEdits } = await import('../src/lib/github/issues/description-edits.mjs');
  const date = '2026-01-03T00:00:00Z';
  for (const [name, link, owner, threadId] of [
    ['gitlab', issue, 'team/tools', 'abc'],
    ['bitbucket', pull, 'team', '37'],
  ]) {
    const gitlab = name === 'gitlab';
    const writes = [];
    const actor = gitlab ? { username: 'robot' } : { nickname: 'robot' };
    const provider = getProvider(name, {
      run: missing,
      fetch: async (url, opts) => {
        const path = new URL(url).pathname;
        if (opts.method !== 'GET') {
          writes.push([path, opts.method, opts.body && JSON.parse(opts.body)]);
          return response({});
        }
        if (path.endsWith('/discussions')) return response([{ id: 'abc', notes: [{ id: 37, resolvable: true, position: { new_path: 'file', new_line: 8 }, author: actor, body: 'finding' }, { id: 38 }] }]);
        if (path.endsWith('/comments'))
          return response({
            values: [
              { id: 37, inline: { path: 'file', to: 8 }, user: actor, content: { raw: 'finding' } },
              { id: 38, parent: { id: 37 } },
              { id: 39, inline: {}, resolution: {} },
            ],
          });
        if (path.endsWith('/notes'))
          return response([
            { system: true, body: 'changed the description', author: actor, created_at: date },
            { system: true, body: 'added label', created_at: date },
          ]);
        if (path.endsWith('/award_emoji')) return response([{ user: actor, name: 'thumbsup', created_at: date }]);
        if (path.endsWith('/activity')) return response({ values: [{ update: { author: actor, date, description: 'new' } }, { update: { description: 'old' } }] });
        if (path.endsWith('/abc123')) return response({ date, committed_date: date });
        assert.ok(path.endsWith(gitlab ? '/merge_requests/13' : '/pullrequests/13'));
        return response({ iid: 13, id: 13, sha: 'abc123', participants: [{ user: actor, approved: true, participated_on: date }] });
      },
    });
    const args = { provider, owner, repo: 'project', prNumber: 13 };
    await withTarget(link, async () => {
      const result = await fetchUnresolvedReviewThreads(args);
      assert.equal(result.ok, true, result.error);
      const [thread] = result.threads;
      assert.equal(result.threads.length, 1);
      assert.equal(String(thread.id), threadId);
      assert.equal(thread.commentCount, 2);
      assert.equal(thread.line, 8);
      assert.match(buildUnresolvedReviewThreadLines(result.threads).join('\n'), /pulls\/13\/threads\/THREAD_ID/);
      await dispatch(provider, ['api', 'repos/' + owner + '/project/pulls/13/threads/' + threadId, '-X', 'PUT', '-F', 'resolved=true']);
      assert.deepEqual(writes, gitlab ? [['/api/v4/projects/team%2Ftools%2Fproject/merge_requests/13/discussions/abc', 'PUT', { resolved: true }]] : [['/2.0/repositories/team/project/pullrequests/13/comments/37/resolve', 'POST', undefined]]);
      const { activity, error } = await fetchReviewBotActivity(args);
      assert.equal(activity?.headCommittedAt, date, error);
      assert.equal(gitlab ? activity.reactions[0].content : activity.reviews[0].state, gitlab ? '+1' : 'APPROVED');
      const edits = await fetchContentEdits({ ...args, number: 13, type: 'pull' });
      assert.deepEqual(
        edits.edits.map(edit => [edit.editor, edit.field]),
        [['robot', 'body']]
      );
    });
  }
});

test('Comparisons use the right project in both directions for renamed forks', async () => {
  for (const name of ['gitlab', 'bitbucket']) {
    const seen = [];
    const p = getProvider(name, {
      run: missing,
      fetch: async url => {
        const { pathname, searchParams: q } = new URL(url);
        const fork = pathname.includes('renamed');
        if (pathname.includes('/refs/branches/')) return response({ target: { hash: fork ? 'sha2' : 'sha1' } });
        if (pathname.endsWith('/commits')) {
          seen.push([fork, q.get('include'), q.get('exclude')]);
          return response({ values: fork ? [{ hash: 'sha2' }] : [] });
        }
        if (pathname.endsWith('/compare')) {
          seen.push([fork, q.get('from_project_id'), q.get('to')]);
          return response({ commits: fork ? [{ id: 'sha2' }] : [] });
        }
        return response({ id: fork ? 2 : 1 });
      },
    });
    const result = JSON.parse(await dispatch(p, ['api', 'repos/team/project/compare/main...author/renamed:topic/test']));
    assert.equal(result.ahead_by, 1);
    assert.equal(result.behind_by, 0);
    assert.deepEqual(
      seen,
      name === 'gitlab'
        ? [
            [true, '1', 'topic/test'],
            [false, '2', 'main'],
          ]
        : [
            [true, 'sha2', 'sha1'],
            [false, 'sha1', 'sha2'],
          ]
    );
  }
});

test('GitLab resolves assignees and filters the source of a same-named branch', async () => {
  const provider = getProvider('gitlab', {
    run: missing,
    fetch: async (url, opts) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/users')) return response([{ id: 88, username: 'bot' }]);
      if (opts.method === 'POST') {
        assert.equal(JSON.parse(opts.body).assignee_id, 88);
        return response({ iid: 13, web_url: gl + '/-/merge_requests/13' });
      }
      if (u.pathname.endsWith('/projects/2')) return response({ path_with_namespace: 'author/renamed' });
      assert.equal(u.searchParams.get('source_branch'), 'task');
      return response([1, 2].map(id => ({ iid: id, state: 'opened', source_branch: 'task', target_project_id: 1, source_project_id: id })));
    },
  });
  assert.equal(await dispatch(provider, ['pr', 'create', '--repo', gl, '--assignee', 'bot', '--head', 'task', '--base', 'main']), gl + '/-/merge_requests/13');
  const results = JSON.parse(await dispatch(provider, ['pr', 'list', '--repo', gl, '--head', 'author/renamed:task']));
  assert.deepEqual(
    results.map(row => row.number),
    [2]
  );
});

test('GitHub API fallback requests all PR states and maps run IDs', async () => {
  const p = getProvider('github', {
    run: missing,
    fetch: async url => {
      const u = new URL(url);
      if (u.pathname.endsWith('/actions/runs')) return response({ workflow_runs: [{ id: 7, head_sha: 'sha', html_url: 'link' }] });
      assert.equal(u.searchParams.get('state'), 'all');
      return response([{ number: 42, state: 'closed', merged_at: '2026-01-02T00:00:00Z' }]);
    },
  });
  assert.equal(JSON.parse(await dispatch(p, ['pr', 'list', '-R', 'team/project', '--state', 'all']))[0].state, 'MERGED');
  assert.equal(JSON.parse(await dispatch(p, ['run', 'list', '-R', 'team/project']))[0].databaseId, 7);
});

test('Agent prompts preserve supplied prose and distinguish review conversations from issues', async () => {
  const { promptText } = await import('../src/lib/prompts/prompt-text.mjs');
  for (const [link, repo, owner] of [
    [issue, gl, 'team/tools'],
    [pull, bb, 'team'],
  ]) {
    const instructions = 'GitHub gh pr view';
    const result = withTarget(link, () => promptText('prompt.system.templates.agent-prompts.buildSystemPrompt.text9', { workspaceInstructions: instructions, owner, repo: 'project', prNumber: 17, issueNumber: 13 }, { locale: 'en' }));
    assert.ok(result.includes(instructions));
    assert.ok(result.includes(repo + (link === issue ? '/-/issues/13' : '/issues/13')));
    assert.ok(result.includes('/pulls/17/conversation'));
    assert.ok(result.includes('/issues/13/comments'));
    assert.ok(result.includes('$(gh auth token)'));
    assert.ok(!result.includes('gh search code'));
  }
});

test('Pipeline logs exclude successful jobs on request and drop credentials on signed redirects', async () => {
  for (const name of ['gitlab', 'bitbucket', 'github']) {
    const p = getProvider(name, {
      run: missing,
      env: { GH_TOKEN: 'fixture' },
      fetch: async (url, opts) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/jobs') || path.endsWith('/steps')) {
          if (name === 'github')
            return response({
              jobs: [
                { id: 1, name: 'check', conclusion: 'failure' },
                { id: 2, conclusion: 'success' },
              ],
            });
          if (name === 'gitlab')
            return response([
              { id: 1, name: 'check', status: 'failed' },
              { id: 2, status: 'success' },
            ]);
          return response({
            values: [
              { uuid: '1', name: 'check', state: { result: { name: 'FAILED' } } },
              { uuid: '2', state: { result: { name: 'SUCCESSFUL' } } },
            ],
          });
        }
        if (path.endsWith('/1/logs')) return new globalThis.Response(null, { status: 302, headers: { location: 'https://storage.example/file' } });
        if (name === 'github') {
          assert.equal(url, 'https://storage.example/file');
          assert.equal(opts.headers?.Authorization, undefined);
        } else assert.match(path, /\/1\/(?:trace|log)$/);
        return new globalThis.Response('failed assertion');
      },
    });
    assert.equal(await dispatch(p, ['run', 'view', '123', '--repo', 'team/project', '--log-failed']), 'check (1)\nfailed assertion');
  }
});

test('Inline reviews verify the current commit and retain file positions', async () => {
  for (const name of ['gitlab', 'bitbucket']) {
    const posts = [];
    const p = getProvider(name, {
      run: missing,
      fetch: async (url, opts) => {
        if (opts.method === 'POST') posts.push(JSON.parse(opts.body));
        return response({ id: 3, sha: 'a1', diff_refs: { base_sha: 'b2', head_sha: 'a1', start_sha: 'c3' } });
      },
    });
    const args = ['api', 'repos/team/project/pulls/3/comments', '--method', 'POST', '--field', 'path=file.js', '--field', 'line=42', '--field', 'body=review'];
    await assert.rejects(dispatch(p, [...args, '--field', 'commit_id=old']), /head changed/);
    await dispatch(p, [...args, '--field', 'commit_id=a1']);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].position?.new_line ?? posts[0].inline?.to, 42);
    assert.equal(posts[0].position?.new_path ?? posts[0].inline?.path, 'file.js');
  }
});

test('GitHub API fallback follows GraphQL cursors for all closing references', async () => {
  const provider = getProvider('github', {
    run: missing,
    fetch: async (_, opts) => {
      const page = JSON.parse(opts.body).variables.endCursor;
      return response({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ number: page ? 2 : 1 }], pageInfo: { hasNextPage: !page, endCursor: 'next' } } } } } });
    },
  });
  const pages = JSON.parse(await dispatch(provider, ['api', 'graphql', '--paginate', '--slurp', '-f', 'query=query($endCursor:String){repository{...}}']));
  assert.deepEqual(
    pages.map(row => row.data.repository.pullRequest.closingIssuesReferences.nodes[0].number),
    [1, 2]
  );
});

test('Review and issue IDs can coincide while preserving removed link repairs across sessions', async () => {
  const { repairHistory } = await import('../src/lib/git-hosting/reviews.mjs');
  const { checkForIssueMetadataChanges } = await import('../src/lib/github/merge/auto-merge-helpers.mjs');
  const { isToolGeneratedComment } = await import('../src/lib/github/comments/tool-comments.mjs');
  for (const [name, link] of [
    ['gitlab', issue],
    ['bitbucket', pull],
  ]) {
    const runner = async () => ({ code: 0, stdout: JSON.stringify({ title: 'issue', body: 'changed' }) });
    const result = await withTarget(link, () => checkForIssueMetadataChanges('team', 'project', 13, { title: 'issue', body: 'previous' }, false, runner, { pullRequestNumber: 13 }));
    assert.equal(result.changed, true);
    const actor = { id: 1, uuid: '1' };
    const notes = [{ id: 1, author: { id: 99, uuid: '99' }, body: 'Hive Mind repaired issue links: ["team/project#10"]' }];
    const p = getProvider(name, {
      run: missing,
      fetch: async (url, opts) => {
        if (url.endsWith('/user')) return response(actor);
        if (opts.method === 'GET') return response(name === 'gitlab' ? notes : { values: notes });
        const saved = { ...JSON.parse(opts.body), id: 2, author: actor };
        notes.push(saved);
        return response(saved);
      },
    });
    const pr = { owner: 'team', repo: 'project', number: 13, type: 'pull' };
    const history = await repairHistory(p, pr);
    assert.deepEqual([...history.keys], []);
    await history.remember(['team/project#10']);
    const after = await repairHistory(p, pr);
    assert.deepEqual([...after.keys], ['team/project#10']);
    await after.remember(['team/project#10']);
    assert.equal(notes.length, 2);
    assert.equal(isToolGeneratedComment(notes[1].body || notes[1].content.raw), true);
  }
});

test('Cleanup, manager recovery and resume preserve provider identity for active checkouts', async () => {
  const { parseRemoteUrl, extractTaskRefsFromCommand, buildActiveMatchers, folderMatchesActiveTask } = await import('../src/lib/cli/cleanup/index.mjs');
  const { solveTask } = await import('../src/hive-manager/task/lib/recovery-command.mjs');
  const { resumablePullRequestUrl } = await import('../src/lib/sessions/resume.mjs');
  const { isCanonicalPullRequestUrl } = await import('../src/lib/formal-ai/attribution.mjs');
  for (const [url, pr, remote] of [
    [gl + '/-/work_items/13', gl + '/-/merge_requests/8', 'git@gitlab.com:team/tools/project.git'],
    [bb + '/issues/13', pull, bb + '.git'],
  ]) {
    const [ref] = extractTaskRefsFromCommand('solve ' + url);
    const matchers = buildActiveMatchers([ref]);
    const folder = { branch: 'issue-13-abcdef123456', remotes: [parseRemoteUrl(remote)] };
    assert.equal(folderMatchesActiveTask(folder, matchers)?.provider, ref.provider);
    assert.equal(folderMatchesActiveTask({ ...folder, remotes: [{ owner: ref.owner, repo: ref.repo }] }, matchers), null);
    assert.equal(solveTask('/codex ' + url).target, parseUrl(url).canonical);
    assert.equal(solveTask('solve ' + pr).target, pr);
    assert.equal(resumablePullRequestUrl(url, pr), pr);
    assert.equal(resumablePullRequestUrl(url, 'https://github.com/team/project/pull/8'), null);
    assert.equal(isCanonicalPullRequestUrl(pr), true);
  }
});

test('Killed sessions update only comments on the original issue or review', async () => {
  const { postKillRecoveryNotice, attachIntermediateSessionLog } = await import('../src/lib/sessions/kill/recovery.mjs');
  const { currentHost } = await import('../src/lib/git-hosting/context.mjs');
  for (const [name, url, comment, route] of [
    ['gitlab', issue, '#note_4', 'issues/13/comments/4'],
    ['bitbucket', pull, '#comment-4', 'pulls/13/conversation/4'],
  ]) {
    let call;
    const opts = {
      pullRequestUrl: url,
      body: 'retry',
      writeFile: async () => {},
      unlink: async () => {},
      runCommand: async (command, args) => {
        call = { command, args };
        return { code: 0, stdout: url + comment };
      },
    };
    assert.equal((await postKillRecoveryNotice({ ...opts, commentUrl: url + comment })).posted, true);
    assert.equal(call.command, process.execPath);
    assert.ok(call.args.includes(name));
    assert.ok(call.args.some(arg => arg.endsWith(route)));
    await postKillRecoveryNotice({ ...opts, commentUrl: 'https://github.com/team/project/pull/13#issuecomment-4' });
    assert.ok(call.args.includes('comment'));
    assert.ok(!call.args.includes('PATCH'));
  }
  const attached = await attachIntermediateSessionLog({ logPath: 'fixture', attachLogs: true, pullRequestUrl: pull, attachLog: async () => currentHost().name === 'bitbucket' });
  assert.equal(attached.uploaded, true);
  assert.equal(currentHost().name, 'github');
});

test('GitHub installation tokens can authenticate without gh or access to a user profile', async () => {
  const installation = getProvider('github', {
    run: missing,
    env: { GITHUB_TOKEN: 'ghs_fixture' },
    fetch: async (url, init) => {
      assert.equal(url, 'https://api.github.com/installation/repositories?per_page=1');
      assert.equal(init.headers.Authorization, 'Bearer ghs_fixture');
      return response({ total_count: 0, repositories: [] });
    },
  });
  assert.match(await dispatch(installation, ['auth', 'status']), /installation/i);
  assert.equal((await installation.checkAuth()).authenticated, true);
});

test('a provider rejection affects only its own Telegram queue entries', async () => {
  const { SolveQueue } = await import('../src/lib/telegram/solve/queue.mjs');
  const queue = new SolveQueue({ verbose: false, autoStart: false });
  queue.updateItemMessage = async () => {};
  const add = url => queue.enqueue({ url, requester: 'fixture', tool: 'agent', infoBlock: 'waiting' });
  const denied = add('https://github.com/team/project/issues/13');
  const waiting = add(issue);
  const ready = add(pull);
  const later = add(gl + '/-/issues/15');
  queue.canStartCommand = async ({ url }) => {
    if (url === denied.url) return { rejected: true, rejectReason: 'GitHub quota' };
    if (url === waiting.url) return { canStart: false, reason: 'GitLab quota' };
    return { canStart: true };
  };
  const [selected] = await queue.findStartableItems();
  assert.equal(selected?.item.id, ready.id);
  assert.deepEqual(
    queue.failed.map(item => item.id),
    [denied.id]
  );
  assert.deepEqual(
    queue.getToolQueue('agent').map(item => item.id),
    [waiting.id, ready.id, later.id]
  );
  await queue.updateAllWaitingItems();
  assert.equal(later.waitingReason, 'GitLab quota');
  assert.notEqual(ready.waitingReason, 'GitLab quota');
  const launched = [];
  queue.isRunning = true;
  queue.sleep = async () => assert.fail('Unexpected queue wait');
  queue.executeItem = async item => {
    launched.push(item.url);
    queue.stop();
  };
  await queue.runConsumer();
  assert.deepEqual(launched, [pull]);
  assert.deepEqual(
    queue.getToolQueue('agent').map(item => item.id),
    [waiting.id, later.id]
  );
});

test('GitLab API usage reads CLI headers and never uses the GitHub quota', async () => {
  const { checkApiLimits } = await import('../src/lib/telegram/solve/queue.throttling.mjs');
  const gitlab = getProvider('gitlab', {
    run: async (file, args) => {
      assert.equal(file, 'glab');
      assert.ok(args.includes('--include'));
      return 'HTTP/2 200 OK\r\nRateLimit-Limit: 100\r\nRateLimit-Remaining: 0\r\n\r\n{}';
    },
    fetch: () => assert.fail('Unexpected REST fallback'),
  });
  const queue = { recordThrottle: () => {} };
  const result = await checkApiLimits(queue, true, 1, 'agent', {
    url: issue,
    getHostingUsage: async provider => {
      assert.equal(provider, 'gitlab');
      const { remaining, limit } = await gitlab.getRateLimitStatus();
      return 1 - Number(remaining) / Number(limit);
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.reasons[0], /GitLab API/);
});

test('Telegram batches resolve blockers on the host of each link without a CLI target', async () => {
  const { createIssueRelationsFetcher } = await import('../src/lib/github/hive/issue-relations.mjs');
  const github = 'https://github.com/team/project/issues/13';
  const bitbucket = bb + '/issues/13';
  const provider = getProvider('bitbucket', {
    fetch: async url => {
      assert.equal(url, 'https://api.bitbucket.org/2.0/repositories/team/project/issues/13');
      return response({ id: 13, state: 'new', links: { html: { href: bitbucket } }, content: { raw: '' } });
    },
  });
  const fetchRelations = createIssueRelationsFetcher({
    provider,
    execGraphQL: async query => {
      assert.equal((query.match(/issue\(number:/g) || []).length, 1);
      return { stdout: JSON.stringify({ data: { r0: { i0: { url: github, state: 'OPEN', parent: null, subIssues: { nodes: [], totalCount: 0 }, blockedBy: { nodes: [], totalCount: 0 }, blocking: { nodes: [], totalCount: 0 } } } } }) };
    },
  });
  const relations = await fetchRelations([github, bitbucket]);
  assert.equal(relations.get('team/project#13').url, github);
  assert.equal(relations.get('bitbucket.org/team/project#13').url, bitbucket);
});

test('a task cannot silently choose between equal repository paths on different hosts', async () => {
  const { parseTaskIssueCreationInput } = await import('../src/lib/github/task/issue-creation.mjs');
  const mixed = parseTaskIssueCreationInput([bb, 'https://github.com/team/project', 'Request'].join('\n'));
  assert.equal(mixed.valid, false);
  assert.equal(parseTaskIssueCreationInput([bb, bb + '.git', 'Request'].join('\n')).repository.url, bb);
});

test('CLI freshness ignores only this job across hosts and issue or review IDs', async () => {
  const { ensureAgenticCliFreshness } = await import('../src/lib/agents/cli/agentic-cli-freshness.mjs');
  const { extractTaskRefsFromCommand } = await import('../src/lib/cli/cleanup/index.mjs');
  const urls = ['https://github.com/team/project/issues/13', issue, gl + '/-/merge_requests/13', pull, bb + '/issues/13'];
  const tasks = extractTaskRefsFromCommand(urls.join(' '));
  assert.equal(tasks.length, urls.length);
  for (const url of urls) {
    let busy;
    await ensureAgenticCliFreshness({
      tools: ['codex'],
      env: {},
      ignoreTasks: [url],
      getActiveTasksImpl: async () => tasks,
      updateImpl: async options => {
        busy = await options.getActiveTasksImpl({});
        return { status: 'busy' };
      },
    });
    assert.deepEqual(
      busy,
      tasks.filter(task => task.provider !== parseUrl(url).provider || task.type !== parseUrl(url).type)
    );
  }
});

test('screen sessions keep subgroup paths safe and separate issue and review numbers', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const bin = await mkdtemp(join(tmpdir(), 'hive-screen-902-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(join(bin, 'screen'), '#!/bin/sh\n[ "$1" = -dmS ]\n', { mode: 0o700 });
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH, HIVE_MIND_SUPPRESS_DEPRECATIONS: '1' };
  const names = new Set();
  for (const url of [issue, gl + '/-/merge_requests/13', pull, bb + '/issues/13']) {
    const { stdout } = await promisify(execFile)(process.execPath, ['src/cli/start-screen.mjs', '--auto-terminate', 'solve', url], { env, timeout: 30000 });
    const name = stdout.match(/detached screen session: (\S+)/)?.[1];
    assert.match(name, /^solve-(?:gitlab|bitbucket)-[\w.-]+$/);
    names.add(name);
  }
  assert.equal(names.size, 4);
});

test('isolated workers receive only the selected host credentials by environment name', async () => {
  const { prepareDockerIsolationStart } = await import('../src/lib/docker/isolation/index.mjs');
  const { workerEnvironment } = await import('../src/orchestrator/lib/workers.mjs');
  const env = { GH_TOKEN: 'github-credential', GITLAB_TOKEN: 'gitlab-credential', BITBUCKET_API_TOKEN: 'bitbucket-credential', BITBUCKET_EMAIL: 'account@example.invalid', BITBUCKET_FORK_WORKSPACE: 'my-forks' };
  const options = { sessionId: 'host-902', env, homeDir: '/home/box', existsSync: () => true };
  for (const [url, selected] of [
    [issue, ['GITLAB_TOKEN']],
    [pull, ['BITBUCKET_API_TOKEN', 'BITBUCKET_EMAIL', 'BITBUCKET_FORK_WORKSPACE']],
    ['https://github.com/team/project/issues/13', ['GH_TOKEN']],
  ]) {
    const { startArgs, launchEnv, mountTargets } = await prepareDockerIsolationStart('solve', [url], options);
    assert.deepEqual(
      Object.keys(env).filter(key => startArgs.includes(key)),
      selected
    );
    assert.equal(mountTargets.includes('/home/box/.config/gh'), selected.includes('GH_TOKEN'));
    const worker = workerEnvironment(url, { ...env, TELEGRAM_BOT_TOKEN: 'private' });
    assert.equal(worker.TELEGRAM_BOT_TOKEN, undefined);
    for (const [key, value] of Object.entries(env)) {
      assert.equal(launchEnv[key], selected.includes(key) ? value : undefined);
      assert.equal(worker[key], launchEnv[key]);
      assert.equal(
        startArgs.some(arg => arg.includes(value)),
        false
      );
    }
  }
  // A routed GitHub task receives only a lease, never the native credentials.
  const routedOptions = { ...options, useRouter: true, routerToken: 'scoped', installGuard: () => ({ installed: true, dir: '/guard' }) };
  const routed = await prepareDockerIsolationStart('solve', ['https://github.com/team/project/issues/13'], routedOptions);
  assert.equal(routed.launchEnv.GH_TOKEN, 'scoped');
  assert.equal(routed.launchEnv.GITLAB_TOKEN, undefined);
  assert.ok(!routed.startArgs.includes('GITLAB_TOKEN'));
});

test('a router lease alone never grants access to another hosting provider', async () => {
  const { prepareDockerIsolationStart, executeWithIsolation } = await import('../src/lib/docker/isolation/index.mjs');
  for (const url of [issue, pull]) {
    const options = { sessionId: 'host-902', env: { HIVE_MIND_USE_ROUTER: '1' }, homeDir: '/home/box', existsSync: () => true, routerToken: 'scoped', installGuard: () => ({ installed: true, dir: '/guard' }) };
    await assert.rejects(prepareDockerIsolationStart('solve', [url], options), /router.*credential/i);
    const launch = await executeWithIsolation('solve', [url, '--use-router'], { backend: 'docker', env: {} });
    assert.equal(launch.success, false);
    assert.match(launch.error, /router.*credential/i);
  }
});

test('the task image can use a host glab login without mounting unrelated config', async () => {
  const { taskCredentials } = await import('../src/lib/git-hosting/transport.mjs');
  const creds = await taskCredentials('gitlab', { GH_TOKEN: 'unrelated' }, async (program, argv) => {
    assert.equal(program, 'glab');
    assert.deepEqual(argv, ['config', 'get', 'token', '--host', 'gitlab.com']);
    return 'login-credential\n';
  });
  assert.deepEqual(creds, { GITLAB_TOKEN: 'login-credential' });
  assert.deepEqual(await taskCredentials('gitlab', {}, missing), {});
});
