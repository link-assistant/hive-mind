/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { getProvider } from '../src/lib/git-hosting/index.mjs';

const target = { owner: 'team', repo: 'app', number: 7 };
const head = 'a'.repeat(40);
const response = data => new globalThis.Response(JSON.stringify(data));

for (const name of ['github', 'gitlab', 'bitbucket']) {
  const record = (merged = false, sha = head, base = 'main') => {
    if (name === 'github') return { number: 7, html_url: 'https://github.com/team/app/pull/7', state: merged ? 'closed' : 'open', merged, head: { sha, ref: 'topic' }, base: { ref: base } };
    if (name === 'gitlab') return { iid: 7, web_url: 'https://gitlab.com/team/app/-/merge_requests/7', state: merged ? 'merged' : 'opened', sha, source_branch: 'topic', target_branch: base };
    return { id: 7, links: { html: { href: 'https://bitbucket.org/team/app/pull-requests/7' } }, state: merged ? 'MERGED' : 'OPEN', source: { commit: { hash: sha }, branch: { name: 'topic' } }, destination: { branch: { name: base } } };
  };
  const fixture = ({ before = record(), after = record(true), lost = false, ack = name === 'github' ? { merged: true, sha: 'b'.repeat(40) } : record(true) } = {}) => {
    const calls = [];
    const p = getProvider(name, {
      apiOnly: true,
      env: {},
      maxAttempts: 1,
      fetch: async (url, { method, body }) => {
        calls.push({ method, url, body: body && JSON.parse(body) });
        if (method === 'GET') return response(calls.length === 1 ? before : after);
        if (lost) throw new Error('unexpected EOF');
        return response(ack);
      },
    });
    return { p, calls };
  };
  test(name + ' verifies the observed merge head and base even after a successful response', async () => {
    for (const after of [record(), record(true, 'c'.repeat(40)), record(true, head, 'other'), { ...record(true), number: 8, iid: 8, id: 8 }, { ...record(true), errors: [{}] }]) {
      const { p, calls } = fixture({ after });
      await assert.rejects(p.mergePullRequest({ ...target, sha: head }));
      assert.deepEqual(
        calls.map(c => c.method),
        ['GET', name === 'bitbucket' ? 'POST' : 'PUT', 'GET']
      );
    }
  });
  test(name + ' refuses to merge an unverified target or a changed head', async () => {
    for (const before of [record(false, 'd'.repeat(40)), { ...record(), number: 8, iid: 8, id: 8 }, { ...record(), error: 'partial' }, {}]) {
      const { p, calls } = fixture({ before });
      await assert.rejects(p.mergePullRequest({ ...target, sha: head }));
      assert.deepEqual(
        calls.map(c => c.method),
        ['GET']
      );
    }
  });
  test(name + ' reads back one merge after lost replies and distinguishes an incomplete acknowledgement', async () => {
    for (const options of [{}, { lost: true }, { ack: {} }]) {
      const { p, calls } = fixture(options);
      const result = await p.mergePullRequest(target);
      assert.deepEqual(
        calls.map(c => c.method),
        ['GET', name === 'bitbucket' ? 'POST' : 'PUT', 'GET']
      );
      if (name !== 'bitbucket') assert.equal(calls[1].body.sha, head);
      assert.equal(result.merged, true);
      assert.equal(result.acknowledged, !options.lost && !options.ack);
    }
  });
  test(name + ' rejects HTTP success envelopes with partial data on CLI and REST', async () => {
    for (const apiOnly of [true, false]) {
      const partial = { errors: [{ message: 'do not echo' }], data: {}, values: [] };
      let calls = 0;
      const p = getProvider(name, {
        apiOnly,
        env: {},
        run: async () => {
          calls++;
          return JSON.stringify(partial);
        },
        fetch: async () => {
          calls++;
          return response(partial);
        },
      });
      await assert.rejects(p.client.request('user'), error => !error.message.includes('do not echo'));
      assert.equal(calls, 1);
    }
  });
}
test('Bitbucket pagination cannot switch repositories or hide malformed cursors', async () => {
  for (const next of ['https://api.bitbucket.org/2.0/repositories/team/other/issues?page=2', {}, false, '']) {
    let count = 0;
    const p = getProvider('bitbucket', { env: {}, fetch: async () => response(++count === 1 ? { values: [], next } : { values: [] }) });
    await assert.rejects(p.client.list('repositories/team/app/issues'));
    assert.equal(count, 1);
  }
});
test('GitHub Projects pagination rejects absent or repeated continuation cursors', async () => {
  for (const endCursor of [undefined, 'repeat']) {
    let count = 0;
    const p = getProvider('github', {
      env: {},
      apiOnly: true,
      fetch: async url => {
        if (url.endsWith('users/team')) return response({ type: 'User' });
        const items = { nodes: [], pageInfo: { hasNextPage: ++count < 4, endCursor } };
        return response({ data: { user: { projectV2: { items } } } });
      },
    });
    await assert.rejects(p.projectItems('team', 1), /cursor/i);
    assert.ok(count <= 2);
  }
});

test('missing account identity, invalid issue numbers and unsafe comment IDs cannot appear successful', async () => {
  for (const name of ['github', 'gitlab', 'bitbucket']) {
    const calls = [];
    const p = getProvider(name, {
      apiOnly: true,
      env: {},
      fetch: async (url, { method }) => {
        calls.push(method);
        return response({});
      },
    });
    assert.equal((await p.checkAuth()).authenticated, false);
    for (const id of ['0', '../other', 0, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(p.addComment({ ...target, commentId: id, type: 'pull', body: 'test' }));
      await assert.rejects(p.getIssue({ ...target, number: id }));
    }
    assert.deepEqual(calls, ['GET']);
  }
});

test('comment receipts bind edited content to the original ID on every host', async () => {
  for (const name of ['github', 'gitlab', 'bitbucket']) {
    for (const [id, text] of [
      [8, 'old'],
      [9, 'new'],
      [8, 'new'],
    ]) {
      const methods = [];
      const p = getProvider(name, {
        apiOnly: true,
        env: {},
        fetch: async (url, { method }) => {
          methods.push(method);
          return response(name === 'bitbucket' ? { id, content: { raw: text } } : { id, body: text });
        },
      });
      const request = p.addComment({ ...target, type: 'pull', commentId: 8, body: 'new' });
      if (id === 8 && text === 'new') assert.equal((await request).id, 8);
      else await assert.rejects(request, /comment/i);
      assert.deepEqual(methods, [name === 'github' ? 'PATCH' : 'PUT']);
    }
  }
});
