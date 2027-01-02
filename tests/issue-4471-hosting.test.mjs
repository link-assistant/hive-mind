/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHostingProvider } from '../src/lib/git-hosting/provider.mjs';

const target = { owner: 'team', repo: 'project', body: 'message' };
const mutations = [
  ['createIssue', { title: 'title' }],
  ['updateIssue', { number: 7 }],
  ['createPullRequest', { title: 'title', head: 'topic', base: 'main' }],
  ['updatePullRequest', { number: 7 }],
  ['commentOnIssue', { number: 7 }],
  ['commentOnIssue', { number: 7, commentId: 9 }],
  ['commentOnPullRequest', { number: 7 }],
  ['commentOnPullRequest', { number: 7, commentId: 9 }],
];
for (const host of ['github', 'gitlab', 'bitbucket']) {
  const make = fetch => new GitHostingProvider(host, { apiOnly: true, env: {}, fetch });
  const native = (type, number = 7, owner = target.owner) => {
    const url = make().buildUrl({ ...target, owner, type, number });
    return { github: { number, html_url: url }, gitlab: { iid: number, web_url: url }, bitbucket: { id: number, links: { html: { href: url } } } }[host];
  };
  test(host + ' requires the native repository and local number before confirming issue and PR writes', async () => {
    for (const [method, args] of mutations.slice(0, 4)) {
      const type = method.endsWith('Issue') ? 'issue' : 'pull';
      const execute = reply => make(async (_, options) => globalThis.Response.json(options.method === 'GET' ? native(type) : reply))[method]({ ...target, ...args });
      const good = await execute(native(type));
      assert.equal(good.number, 7);
      for (const invalid of [{ id: 7 }, native(type, 7, 'unrelated'), ...(args.number ? [native(type, 8)] : [])]) await assert.rejects(execute(invalid), /native/i, method);
    }
  });
  test(host + ' issues, PRs and comments do not replay ambiguous mutations or accept incomplete receipts', { timeout: 10000 }, async () => {
    for (const [method, args] of mutations) {
      for (const fault of ['timeout-before', 'timeout-after', 'reset', 'truncated', 401, 403, 429]) {
        const writes = [];
        const effects = [];
        const client = make(async (url, options) => {
          if (options.method === 'GET') return globalThis.Response.json(native('pull'));
          writes.push(url);
          if (typeof fault === 'number') return new globalThis.Response('private diagnostic', { status: fault, headers: { 'Retry-After': '1' } });
          if (fault !== 'timeout-before') effects.push(url);
          if (fault === 'truncated') return new globalThis.Response('{"private diagnostic":');
          const code = fault === 'reset' ? 'ECONNRESET' : 'ETIMEDOUT';
          throw Object.assign(new Error(code), { code });
        });
        await assert.rejects(client[method]({ ...target, ...args }), error => !error.message.includes('private diagnostic') && (typeof fault !== 'number' || error.status === fault), method + ' ' + fault);
        assert.equal(writes.length, 1, method + ' ' + fault);
        assert.equal(effects.length, Number(typeof fault === 'string' && fault !== 'timeout-before'));
      }
    }
  });
}

test('a GitLab fork submits through the source and verifies the review in the destination', async () => {
  const client = new GitHostingProvider('gitlab', {
    apiOnly: true,
    env: {},
    fetch: async (url, options) => {
      if (options.method === 'GET') {
        assert.match(url, /projects\/team%2Fproject$/);
        return globalThis.Response.json({ id: 12, path_with_namespace: 'team/project' });
      }
      assert.match(url, /projects\/author%2Ffork\/merge_requests$/);
      assert.equal(JSON.parse(options.body).target_project_id, 12);
      return globalThis.Response.json({ iid: 7, web_url: 'https://gitlab.com/team/project/-/merge_requests/7' });
    },
  });
  const result = await client.createPullRequest({ ...target, head: 'author:topic', forkRepo: 'fork', base: 'main', title: 'change' });
  assert.equal(result.number, 7);
});
