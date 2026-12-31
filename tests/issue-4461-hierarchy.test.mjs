/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseParentSplitSection, TASK_SPLIT_MARKER_START as open, TASK_SPLIT_MARKER_END as close } from '../src/lib/github/task/split-section.mjs';
import { hierarchy, attachChild } from '../src/lib/git-hosting/hierarchy.mjs';

const target = { owner: 'team', repo: 'app', number: 1 };
const section = rows => [open, '## Split Tasks', '', ...rows, close].join('\n');
const good = section(['- [ ] #2 title', '- [X] #3 next']);

test('a broken split marker never authorizes another batch or claims an empty success', async () => {
  assert.equal(parseParentSplitSection('other content'), null);
  assert.deepEqual(parseParentSplitSection(good), [
    { number: 2, title: 'title' },
    { number: 3, title: 'next' },
  ]);
  for (const body of [open, close, close + open, good + good, section([]), section(['- [ ] #0 bad']), section(['- [ ] #9007199254740993 huge']), section(['- [ ] #2 title', '- [ ] #2 again']), section(['- [ ] #2 title', '- [ ] #3broken'])]) {
    assert.throws(() => parseParentSplitSection(body), /split/i);
    await assert.rejects(hierarchy({ bb: true }, target, { body }), /split/i);
  }
});

const page = (cursor, id = 'gid://gitlab/WorkItem/30') => ({ data: { namespace: { workItem: { id, features: { hierarchy: { children: { nodes: [], pageInfo: { hasNextPage: cursor !== null, endCursor: cursor } } } } } } } });
const provider = (...replies) => ({
  gl: true,
  client: {
    request: async () => {
      assert.ok(replies.length, 'unexpected request');
      return replies.shift();
    },
  },
});

test('GitLab hierarchy rejects cursor cycles, changed identity and incomplete pagination before writing', async () => {
  for (const pages of [[page('a'), page('b'), page('a'), page(null)], [page('a'), page(null, 'gid://gitlab/WorkItem/31')], [page(null, '')], [{ data: { namespace: { workItem: { id: 'x' } } } }]]) {
    await assert.rejects(hierarchy(provider(...pages), target), /hierarchy|work item/i);
  }
  const missing = page(null);
  delete missing.data.namespace.workItem.features.hierarchy.children.pageInfo.hasNextPage;
  await assert.rejects(hierarchy(provider(missing), target), /hierarchy/i);
});

test('an attachment must confirm the same parent and child even with an HTTP success', async () => {
  const ack = id => ({ data: { workItemUpdate: { errors: [], workItem: { id } } } });
  const id = 'gid://gitlab/WorkItem/30';
  await assert.rejects(attachChild(provider(page(null), ack('gid://gitlab/WorkItem/33')), target, 31), /confirm|attach/i);
  await assert.rejects(attachChild(provider(page(null), ack(id), page(null)), target, 31), /confirm|attach/i);
  const linked = page(null);
  linked.data.namespace.workItem.features.hierarchy.children.nodes.push({ id: 'gid://gitlab/WorkItem/31', iid: '4', project: { fullPath: 'team/app' }, state: 'OPEN' });
  assert.deepEqual(await attachChild(provider(page(null), ack(id), linked), target, 31), { id });
  assert.deepEqual(await attachChild(provider(linked), target, 31), { id });
  assert.deepEqual(await attachChild(provider(page(null), null, linked), target, 31), { id });
  await assert.rejects(attachChild(provider(page(null), null, page(null)), target, 31), /confirm/);
  await assert.rejects(attachChild(provider(page(null)), target, 30), /itself/);
  await assert.rejects(attachChild(provider(), target, [31]), /child ID/);
});
