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

test('invalid cleanup controls stop before contacting GitHub', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  for (const config of [{ CLEANUP_DRY_RUN: 'tru' }, { CLEANUP_REQUIRE_BRANCH_DELETION: 'yes' }, { CLEANUP_TIME_BUDGET_MINUTES: '-1' }, { CLEANUP_MAX_AGE_HOURS: ' ' }, { GITHUB_REPOSITORY: 'o/r?other' }]) {
    await assert.rejects(promisify(execFile)(process.execPath, ['scripts/cleanup-task-fixtures.mjs'], { env: { PATH: '/no-executables', GITHUB_REPOSITORY: 'o/r', ...config } }), error => error.code === 1 && /Invalid cleanup|Valid GITHUB_REPOSITORY/.test(error.stderr));
  }
});
