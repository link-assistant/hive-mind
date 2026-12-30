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
