/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { protectBranch, deleteTestRepository, verifyFixtureIssue, verifyFixturePush } from '../src/lib/github/cli/repository-operations.mjs';

test('protection requires readback and never resets stricter policy or unrelated repository settings', async () => {
  const rules = { required_pull_request_reviews: { required_approving_review_count: 2 }, allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false } };
  for (const existing of [true, false]) {
    const calls = [];
    const request = async (path, options) => {
      if (options) {
        calls.push(options);
        return null;
      }
      return path.endsWith('/protection') ? rules : { name: 'a/b', protected: existing };
    };
    assert.equal(await protectBranch('org/repo', 'a/b', request), 'a/b');
    assert.equal(calls.length, Number(!existing));
    if (!existing) assert.equal(calls[0].singleAttempt, true);
  }
  await assert.rejects(
    protectBranch('org/repo', 'main', async path => (path.endsWith('/protection') ? {} : { name: 'main', protected: false })),
    /Cannot verify/
  );
  await assert.rejects(
    protectBranch('org/repo', 'main', async () => {
      throw new Error('denied');
    }),
    /denied/
  );
});

test('test cleanup refuses replacements and archived repositories, requires explicit deletion receipt', async () => {
  const repo = { id: 'ID', name: 'fixture' };
  const current = { full_name: 'org/fixture', node_id: 'ID', archived: false };
  for (const updated of [{ node_id: 'new' }, { archived: true }, { archived: null }, { full_name: 'new/fixture' }]) {
    await assert.rejects(deleteTestRepository('org', repo, false, { request: async () => ({ ...current, ...updated }), execute: assert.fail }), /identity/);
  }
  const request = async () => current;
  await assert.rejects(deleteTestRepository('org', repo, false, { request, execute: async () => '' }), /unconfirmed/);
  await deleteTestRepository('org', repo, false, {
    request,
    execute: async (args, opts) => {
      assert.equal(opts.maxAttempts, 1);
      assert.equal(opts.transientMaxAttempts, 1);
      return 'HTTP/2.0 204 No Content\n';
    },
  });
});
test('test creation requires the expected published commit and same repository issue URL', async () => {
  const sha = 'a'.repeat(40);
  await verifyFixturePush('org/project', sha, async () => ({ commit: { sha } }));
  await assert.rejects(
    verifyFixturePush('org/project', sha, async () => ({ commit: { sha: 'b'.repeat(40) } })),
    /fixture commit/
  );
  assert.throws(() => verifyFixtureIssue('org/project', 'https://github.com/org/other/issues/1'), /receipt/);
  verifyFixtureIssue('org/project', 'https://github.com/org/project/issues/1');
});
