/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProgressMonitor, utils } from '../src/lib/github/solve/progress-monitoring.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';

const todos = [{ content: 'Check the candidate', status: 'completed' }];
function fixture(mode, run) {
  const logs = [];
  const tag =
    opts =>
    (parts, ...args) =>
      run(String.raw(parts, ...args), opts.stdin);
  const $ = (parts, ...args) => (Array.isArray(parts) ? tag({})(parts, ...args) : tag(parts));
  const monitor = createProgressMonitor({ owner: 'o', repo: 'r', prNumber: 3, displayMode: mode, $, log: async line => logs.push(line) });
  return { monitor, logs, update: () => monitor.updateProgress(todos, true) };
}
const answer = (data, code = 0) => ({ code, stdout: JSON.stringify(data) });
test('unverified comments cannot claim another session marker or trigger a second creation', async () => {
  let writes = 0;
  const { monitor, logs, update } = fixture('comment', cmd => {
    if (cmd.includes('-X POST') || cmd.includes('-X PATCH')) {
      writes++;
      return answer({ id: 17, body: 'stale' });
    }
    return answer(72);
  });
  assert.deepEqual(await Promise.all([update(), update()]), [false, false]);
  assert.equal(await update(), false);
  assert.equal(writes, 1);
  assert.equal(monitor.commentId, null);
  assert.doesNotMatch(logs.join(' '), /Updated progress/);
});
test('progress uses one confirmed creation and edits only that ID on every host', async () => {
  for (const provider of ['github', 'gitlab', 'bitbucket'])
    await withTarget({ provider }, async () => {
      const writes = [];
      const { monitor, update } = fixture('comment', (cmd, input) => {
        if (!cmd.includes('-X ')) return answer(null, 1);
        writes.push(cmd);
        return answer({ id: writes.length > 2 ? 99 : 23, body: JSON.parse(input).body });
      });
      assert.equal(await update(), true);
      assert.equal(await update(), true);
      assert.equal(await update(), false);
      assert.equal(monitor.commentId, '23');
      assert.equal(writes.length, 3);
      assert.match(writes[0], /-X POST/);
      assert.match(writes[1], /\/23 -X PATCH/);
    });
});
test('incomplete or changed descriptions and malformed markers cannot authorize an edit', async () => {
  const { PROGRESS_SECTION_START: start, PROGRESS_SECTION_END: end } = utils.CONFIG;
  for (const first of [answer({}), answer({ body: '' }, 1), answer({ body: 'hello', errors: [{}] }), answer({ body: end + start }), answer({ body: start + start + end }), answer({ body: 'old' })]) {
    let reads = 0,
      writes = 0;
    const { update } = fixture('pr', cmd => {
      if (cmd.includes('gh pr view')) return reads++ ? answer({ body: 'new' }) : first;
      writes++;
      return answer({});
    });
    assert.equal(await update(), false);
    assert.equal(writes, 0);
  }
});
test('verify description after an ambiguous edit and preserve unrelated prose', async () => {
  for (const accepted of [true, false]) {
    let body = 'Fixes #7\n',
      writes = 0;
    const { logs, update } = fixture('pr', (cmd, input) => {
      if (cmd.includes('gh pr view')) return answer({ body });
      writes++;
      if (accepted) body = input;
      throw new Error('--token=private-canary');
    });
    assert.equal(await update(), accepted);
    assert.equal(writes, 1);
    assert.doesNotMatch(logs.join(' '), /private-canary/);
    if (accepted) assert.match(body, /^Fixes #7[\s\S]+Check the candidate/);
  }
});

test('a later event reconciles a lost creation by identity and exact content before editing', async () => {
  let saved,
    reads = 0;
  const mutations = [];
  const { update, monitor } = fixture('comment', (cmd, input) => {
    if (cmd.includes('-X POST')) {
      saved = JSON.parse(input).body;
      mutations.push('post');
      throw new Error('ECONNRESET');
    }
    if (cmd.includes('-X PATCH')) {
      mutations.push(cmd);
      return answer({ id: 73, body: JSON.parse(input).body });
    }
    if (cmd.includes('api user')) return { code: 0, stdout: 'me' };
    return answer([reads++ ? [{ id: 73, user: { login: 'me' }, body: saved, created_at: new Date().toISOString() }] : []]);
  });
  assert.equal(await update(), false);
  assert.equal(await update(), true);
  assert.equal(monitor.commentId, '73');
  assert.equal(mutations.length, 2);
  assert.match(mutations[1], /comments\/73 -X PATCH/);
});
