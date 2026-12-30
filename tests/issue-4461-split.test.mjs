/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTaskArguments } from '../src/lib/cli/tasks/config.mjs';
import { extractTaskSplitJson, normalizeSplitTasks, TASK_SPLIT_MARKER_START } from '../src/lib/github/task/split.mjs';

const tasks = [
  { title: 'Step one', body: 'Do A' },
  { title: 'Step two', body: 'Do B', dependencies: [1] },
];
test('only safe integer split counts reach the planner', () => {
  const parse = value => parseTaskArguments(['node', 'task', 'https://github.com/a/b/issues/1', '--split', '--split-count', value]);
  for (const value of ['2.5', 'Infinity', '9007199254740992', 'bad']) assert.throws(() => parse(value), /split-count/);
  assert.equal(parse('2').splitCount, 2);
});

test('malformed split tasks cannot change the managed section or silently drop dependency edges', () => {
  for (const extra of [{ title: {} }, { body: [] }, { title: 'extra\n- [ ] #123' }, { body: TASK_SPLIT_MARKER_START }, { body: 'Split from: https://bitbucket.org/a/b/issues/2' }, { dependencies: 1 }, { dependencies: [true] }, { dependencies: [1] }, { dependencies: [2] }]) {
    assert.throws(() => normalizeSplitTasks([{ ...tasks[0], ...extra }, tasks[1]], 2, { strict: true }), /split/i, JSON.stringify(extra));
  }
  assert.deepEqual(normalizeSplitTasks(tasks, 2, { strict: true })[1].dependencies, [1]);
});

test('deep tool envelopes can be read without recursive stack use', () => {
  const output = '{"event":' + '['.repeat(4000) + JSON.stringify(JSON.stringify({ tasks })) + ']'.repeat(4000) + '}';
  assert.deepEqual(extractTaskSplitJson(output), { tasks });
});

import * as children from '../src/lib/github/task/children.mjs';
import { withTarget, issueUrlFor } from '../src/lib/git-hosting/context.mjs';
import { readFile } from 'node:fs/promises';
import { parseParentSplitSection } from '../src/lib/github/task/split-section.mjs';

function hostFixture(host) {
  const url = n => issueUrlFor('a', 'b', n);
  const parent = { owner: 'a', repo: 'b', url: url(1), number: 1, title: 'Parent', body: 'Original', labels: [], state: 'OPEN' };
  const issues = [],
    linked = [],
    comments = [];
  const state = { parent, issues, linked, comments, posts: 0, edits: 0 };
  const response = data => ({ code: 0, stdout: JSON.stringify(data) });
  state.run = async (file, args) => {
    const [cmd, action, id] = args;
    const option = name => args[args.indexOf(name) + 1];
    assert.equal(file, 'gh');
    if (cmd === 'issue' && action === 'view') return response({ ...parent, ...state.override });
    if (cmd === 'issue' && action === 'edit') {
      state.edits++;
      if (!state.ignoreEdit) parent.body = await readFile(option('--body-file'), 'utf8');
      return { code: 1, stderr: 'lost reply' };
    }
    if (cmd === 'issue' && action === 'create') {
      const number = 2 + issues.length;
      const row = { number, id: 100 + number, html_url: url(number), title: option('--title'), body: await readFile(option('--body-file'), 'utf8'), state: 'open' };
      issues.push(row);
      return { code: 0, stdout: url(number) };
    }
    if (cmd === 'issue' && action === 'comment') {
      comments.push({ id: 88, body: option('--body') });
      return { code: 1, stderr: 'lost reply' };
    }
    if (cmd === 'api' && action.startsWith('repos/a/b/issues?')) return response([issues]);
    if (cmd === 'api' && action.startsWith('repos/a/b/issues/1/comments')) return response([comments]);
    if (cmd === 'api' && action.startsWith('repos/a/b/issues/1/sub_issues')) return response([linked]);
    if (cmd === 'api' && action === '-X' && id === 'POST') {
      state.posts++;
      const row = issues.find(r => 'sub_issue_id=' + r.id === args.at(-1));
      if (!state.ignoreLink) linked.push(host === 'gitlab' ? { ...row, id: 'gid://gitlab/WorkItem/' + row.id } : row);
      return { code: 1, stderr: 'lost reply' };
    }
    if (cmd === 'api' && /^repos\/a\/b\/issues\/\d+$/.test(action)) {
      const row = issues.find(r => action.endsWith('/' + r.number));
      return response({ ...row, ...state.childOverride });
    }
    throw new Error('Unexpected fixture command ' + cmd + ' ' + action);
  };
  state.publish = () => children.publishSplit({ ...parent }, normalizeSplitTasks(tasks, 2, { strict: true }), { run: state.run });
  return state;
}
test('a mismatched parent receipt cannot start a split', async () => {
  const f = hostFixture('github');
  for (f.override of [{ number: 2 }, { url: 'https://github.com/x/y/issues/1' }, { errors: [{}] }, { labels: [{}] }, { body: undefined }]) await assert.rejects(children.fetchIssue(f.parent, f.run), /issue/i);
});

for (const host of ['github', 'gitlab', 'bitbucket'])
  test(host + ' verifies the pending batch, child identity and final split after lost replies', () =>
    withTarget({ provider: host }, async () => {
      const f = hostFixture(host);
      f.ignoreEdit = true;
      await assert.rejects(f.publish(), /confirm|verify/i);
      assert.equal(f.issues.length, 0);
      f.ignoreEdit = false;
      f.childOverride = { html_url: issueUrlFor('else', 'other', 2) };
      await assert.rejects(f.publish(), /issue/i);
      assert.equal(f.issues.length, 1);
      assert.equal(f.posts, 0);
      assert.throws(() => parseParentSplitSection(f.parent.body), /pending/i);
      assert.equal(await children.recoverSplitTasks(f.parent, 2, f.run), null);
      f.childOverride = null;
      const [first] = f.issues;
      f.issues.push({ ...first, id: 109, number: 9, html_url: issueUrlFor('a', 'b', 9) });
      await assert.rejects(f.publish(), /ambiguous|duplicate/i);
      f.issues.pop();
      f.ignoreLink = host !== 'bitbucket';
      if (f.ignoreLink) {
        await assert.rejects(f.publish(), /attach|link/i);
        assert.equal(f.issues.length, 2);
        assert.equal(f.comments.length, 0);
        f.issues.reverse();
        const recovered = await children.recoverSplitTasks(f.parent, 2, f.run);
        assert.deepEqual(recovered, normalizeSplitTasks(tasks, 2, { strict: true }));
        f.issues[0].title += ' changed';
        await assert.rejects(children.recoverSplitTasks(f.parent, 2, f.run), /changed/);
        f.issues[0].title = tasks[1].title;
        f.ignoreLink = false;
      }
      const result = await f.publish();
      assert.deepEqual(
        result.map(issue => issue.number),
        [2, 3]
      );
      assert.equal(f.issues.length, 2);
      assert.equal(f.linked.length, host === 'bitbucket' ? 0 : 2);
      assert.deepEqual(
        parseParentSplitSection(f.parent.body).map(child => child.number),
        [2, 3]
      );
      assert.equal(f.comments.length, 1);
      assert.ok(f.parent.body.startsWith('Original'));
    })
  );

test('standalone child, link and parent helpers keep their original call boundaries', async () => {
  const f = hostFixture('github');
  const [task] = normalizeSplitTasks(tasks, 2);
  const child = await children.createChildIssue(f.parent, task, 0, 2, { run: f.run });
  assert.equal(child.restId, 102);
  assert.doesNotMatch(f.issues[0].body, /hive-split-batch/);
  await children.linkChildIssue(f.parent, child, f.run);
  await children.linkChildIssue(f.parent, child, f.run);
  assert.equal(f.posts, 1);
  await children.updateParentIssue(f.parent, [child], { run: f.run });
  assert.equal(f.comments.length, 1);
  assert.equal(parseParentSplitSection(f.parent.body)[0].number, child.number);
});
