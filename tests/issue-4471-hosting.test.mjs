/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHostingProvider } from '../src/lib/git-hosting/provider.mjs';

const target = { owner: 'team', repo: 'project', body: 'message' };
const faults = ['timeout-before', 'timeout-after', 'reset', 'truncated', 'malformed', 401, 403, 429];
const mutations = [
  ['createIssue', { title: 'title' }],
  ['updateIssue', { number: 7 }],
  ['createPullRequest', { title: 'title', head: 'topic', base: 'main' }],
  ['updatePullRequest', { number: 7 }],
  ['commentOnIssue', { number: 7 }],
  ['commentOnIssue', { number: 7, commentId: 9 }],
  ['commentOnPullRequest', { number: 7 }],
  ['commentOnPullRequest', { number: 7, commentId: 9 }],
  ['createGist', { filename: 'log', content: 'private' }],
  ['forkRepository', { name: 'other' }],
  ['markPullRequestReady', { number: 7, body: undefined }],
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
      const alternate = host === 'github' ? { number: 7, web_url: good.url } : { ...native(type, 7, 'other'), html_url: good.url };
      for (const invalid of [{ id: 7 }, alternate, native(type, 7, 'unrelated'), ...(args.number ? [native(type, 8)] : [])]) await assert.rejects(execute(invalid), /native/i, method);
    }
  });
  const pending = () => ({ ...native('pull'), title: 'Draft: change', draft: true, node_id: 'node-7' });
  const ready = client => client.markPullRequestReady({ owner: target.owner, repo: target.repo, number: 7 });
  test(host + ' verifies the draft before writing and observes accepted transitions across restart', async () => {
    let writes = 0;
    let row;
    const restart = () =>
      ready(
        make(async (_, options) => {
          if (options.method === 'GET') return globalThis.Response.json(row);
          writes++;
          row = { ...pending(), draft: false, title: 'change' };
          throw Object.assign(new Error('lost acknowledgement'), { code: 'ETIMEDOUT' });
        })
      );
    for (row of [{ ...pending(), ...native('pull', 7, 'other') }, { ...pending(), draft: undefined }, ...(host === 'github' ? [{ ...pending(), node_id: undefined }] : [])]) await assert.rejects(restart(), /native/i);
    assert.equal(writes, 0);
    row = pending();
    await assert.rejects(restart(), /lost acknowledgement/);
    assert.equal((await restart()).isDraft, false);
    assert.equal(writes, 1);
  });
  test(host + ' observes both ready and draft transitions', async () => {
    let row = pending();
    const client = make(async (_, options) => {
      if (options.method === 'GET') return globalThis.Response.json(row);
      const payload = JSON.parse(options.body);
      const draft = !row.draft;
      row = { ...row, draft, title: draft ? 'Draft: change' : 'change' };
      if (host === 'github') {
        const operation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
        assert.ok(payload.query.includes(operation));
        assert.equal(payload.variables.id, row.node_id);
        return globalThis.Response.json({ data: { [operation]: { pullRequest: { id: row.node_id } } } });
      }
      if (host === 'bitbucket') assert.equal(payload.draft, draft);
      assert.equal(payload.title, host === 'gitlab' ? row.title : draft ? 'change' : 'Draft: change');
      return globalThis.Response.json(row);
    });
    assert.equal((await ready(client)).isDraft, false);
    assert.equal((await client.updatePullRequest({ owner: target.owner, repo: target.repo, number: 7, draft: true })).isDraft, true);
  });
  test(host + ' rejects unrelated or unchanged draft receipts', async () => {
    for (const id of ['node-7', 'other']) {
      const client = make(async (_, options) => globalThis.Response.json(options.method === 'GET' ? pending() : host === 'github' ? { data: { markPullRequestReadyForReview: { pullRequest: { id } } } } : { ...pending(), ...(id === 'other' ? native('pull', 8) : {}) }));
      await assert.rejects(ready(client), /draft|native/i);
    }
  });
  if (host !== 'bitbucket')
    test(host + ' CLI failures preserve the reason without disclosing diagnostics or replaying writes', async () => {
      for (const [method, args] of mutations)
        for (const fault of faults) {
          let writes = 0;
          let accepted = false;
          const client = new GitHostingProvider(host, {
            env: {},
            run: async (_, argv) => {
              if (argv[argv.indexOf('--method') + 1] === 'GET') return JSON.stringify(pending());
              writes++;
              accepted = typeof fault === 'string' && fault !== 'timeout-before';
              if (fault === 'truncated') return '{"private":';
              if (fault === 'malformed') return 'private-diagnostic';
              const reason = typeof fault === 'number' ? 'HTTP ' + fault : fault === 'reset' ? 'connection reset by peer' : 'timed out';
              const stderr = reason + ' private-diagnostic';
              throw Object.assign(new Error(stderr), { stderr, code: 1 });
            },
            fetch: () => assert.fail('unexpected fallback'),
          });
          const expected = typeof fault === 'number' ? 'HTTP ' + fault : fault === 'reset' ? 'transport' : fault.startsWith('timeout') ? 'timeout' : 'malformed JSON';
          await assert.rejects(client[method]({ ...target, ...args }), error => error.message.includes(expected) && !error.message.includes('private') && !error.stderr, method + ' ' + fault);
          assert.equal(writes, 1, method);
          assert.equal(accepted, typeof fault === 'string' && fault !== 'timeout-before');
        }
    });
  test(host + ' verifies label writes and observes an accepted update on retry', async () => {
    const item = { owner: target.owner, repo: target.repo, number: 7, type: 'pull' };
    let writes = 0;
    let labels = [];
    let invalid = true;
    const run = () =>
      make(async (url, options) => {
        if (options.method === 'GET') {
          if (host === 'bitbucket') return globalThis.Response.json(url.endsWith('/user') ? { uuid: 'self' } : { values: labels });
          return globalThis.Response.json({ ...native('pull'), labels });
        }
        writes++;
        if (invalid) return globalThis.Response.json(host === 'bitbucket' ? { ...JSON.parse(options.body), id: 2, user: { uuid: 'other' } } : host === 'github' ? [] : { ...native('pull'), labels: [] });
        labels = host === 'bitbucket' ? [{ ...JSON.parse(options.body), id: 2, user: { uuid: 'self' } }] : host === 'github' ? [{ name: 'ready' }] : ['ready'];
        throw Object.assign(new Error('lost acknowledgement'), { code: 'ETIMEDOUT' });
      }).setLabels(item, ['ready']);
    await assert.rejects(run(), /label/i);
    invalid = false;
    await assert.rejects(run(), /lost acknowledgement/);
    assert.deepEqual(await run(), [{ name: 'ready' }]);
    assert.equal(writes, 2);
  });
  if (host === 'github')
    test('GitHub issue label endpoints accept native PR rows and canonical label case', async () => {
      const client = make(async (_, options) => globalThis.Response.json(options.method === 'GET' ? { ...native('pull'), pull_request: {}, labels: [] } : [{ name: 'Ready' }]));
      assert.deepEqual(await client.setLabels({ ...target, type: 'issue', number: 7 }, ['ready']), [{ name: 'Ready' }]);
    });
  test(host + ' mutations do not replay ambiguous mutations or accept incomplete receipts', { timeout: 10000 }, async () => {
    for (const [method, args] of mutations) {
      for (const fault of faults) {
        const writes = [];
        const effects = [];
        const client = make(async (url, options) => {
          if (options.method === 'GET') return globalThis.Response.json(pending());
          writes.push(url);
          if (typeof fault === 'number') return new globalThis.Response('private diagnostic', { status: fault, statusText: 'private', headers: { 'Retry-After': '1' } });
          if (fault !== 'timeout-before') effects.push(url);
          if (fault === 'malformed') return new globalThis.Response('private-diagnostic');
          if (fault === 'truncated') return new globalThis.Response('{"private diagnostic":');
          const code = fault === 'reset' ? 'ECONNRESET' : 'ETIMEDOUT';
          throw Object.assign(new Error(code), { code });
        });
        await assert.rejects(client[method]({ ...target, ...args }), error => !error.message.includes('private') && (typeof fault !== 'number' || error.status === fault), method + ' ' + fault);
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
