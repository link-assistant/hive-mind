/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureList } from '../src/lib/github/automation/fixtures/pages.mjs';
const url = 'repos/a/b/pulls?state=all&per_page=100';
const pull = { number: 1, state: 'closed', base: { ref: 'a' }, head: { ref: 'b', sha: 'abc', repo: { full_name: 'a/b' } } };
test('discard pull request bodies before buffering every cleanup page, preserving ownership and SHA', async () => {
  const second = { ...pull, number: 2, head: { ...pull.head, repo: { full_name: null } } };
  const records = await fixtureList(url, async args => {
    assert.deepEqual(args.slice(0, 4), ['api', url, '--paginate', '--jq']);
    assert.doesNotMatch(args[4], /body|description|comments/);
    assert.match(args[4], /head\.sha/);
    assert.match(args[4], /head\.repo\.full_name/);
    return [[pull], [second]].map(page => JSON.stringify(page)).join('\n') + '\n';
  });
  assert.deepEqual(records, [pull, second]);
});
test('reject truncated, missing or malformed fixture pages before authorizing cleanup', async () => {
  for (const output of ['', 'null', '[{"number":1}]', '[]\n{}', '[]\n[']) await assert.rejects(fixtureList(url, async () => output));
  assert.deepEqual(await fixtureList(url, async () => '[]'), []);
});
