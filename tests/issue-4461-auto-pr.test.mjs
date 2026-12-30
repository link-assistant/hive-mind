/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyBranchOnGitHub } from '../src/lib/github/pulls/auto-pr-push-sync.mjs';
import { handleCompareApiNotReady } from '../src/lib/github/pulls/auto-pr-compare-readiness.mjs';
import { removePlaceholderFromGitignore } from '../src/lib/github/pulls/auto-pr-placeholder.mjs';
import { createPullRequestBaseBranchCommandIntervention } from '../src/lib/github/pulls/pr-base-command-intervention.mjs';
import { getPullRequestBaseBranch } from '../src/lib/github/pulls/pr-base-guard.mjs';
import * as recovery from '../src/lib/github/pulls/pr-idempotency.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';

const expectedSha = 'a'.repeat(40);
const args = { argv: {}, owner: 'acme', repo: 'project', branchName: 'task', tempDir: '.', log: async () => {}, expectedSha };
test('a branch lookup denied or showing a different commit cannot verify or repeat the push', async () => {
  for (const result of [
    { code: 1, stderr: 'HTTP 403' },
    { code: 0, stdout: JSON.stringify({ name: 'task', commit: { sha: 'b'.repeat(40) } }) },
  ]) {
    const calls = [];
    await assert.rejects(
      verifyBranchOnGitHub({
        ...args,
        $: () => async strings => {
          calls.push(strings.join(''));
          return result;
        },
      })
    );
    assert.equal(
      calls.some(cmd => cmd.includes('git push')),
      false
    );
  }
});
test('a concealed fork is unknown and does not establish an unrelated repository', async () => {
  await assert.rejects(handleCompareApiNotReady({ ...args, argv: { fork: true }, forkedRepo: 'user/project', compareResult: { stderr: 'HTTP 404' }, formatAligned: () => '', $: () => async () => ({ code: 1, stderr: 'HTTP 403' }) }), /could not verify fork/i);
});
test('failed check-ignore cannot certify rule removal', async () => {
  const result = await removePlaceholderFromGitignore({ ...args, fileName: '.gitkeep', $: () => async () => ({ code: 128 }) });
  assert.equal(result.removed, false);
});
test('unconfirmed base guard reads and corrections cannot signal success', async () => {
  await assert.rejects(getPullRequestBaseBranch({ ...args, prNumber: 7, $: async () => ({ code: 0, stdout: 'main', truncated: true }) }));
  const guard = createPullRequestBaseBranchCommandIntervention({ expectedBaseBranch: 'main', prNumber: 7, sendInput: async () => ({ ok: false }) });
  // github-retry-ok: parse a simulated command event without executing it.
  await guard.handleCommand('gh pr edit 7 --base other');
  assert.equal(guard.wasSent(), false);
  assert.ok(guard.getIntervention());
});
test('creation and recovery require an open matching head, source, base and target URL', async () => {
  for (const [provider, path] of [
    ['github', 'github.com/acme/project/pull'],
    ['gitlab', 'gitlab.com/acme/project/-/merge_requests'],
    ['bitbucket', 'bitbucket.org/acme/project/pull-requests'],
  ]) {
    await withTarget({ provider }, async () => {
      const url = 'https://' + path + '/7';
      const row = { url, number: 7, state: 'OPEN', headRefName: 'task', headRepository: { name: 'project' }, headRepositoryOwner: { login: 'acme' }, headRefOid: expectedSha, baseRefName: 'main' };
      const expected = { ...args, headRef: 'task', base: 'main', source: 'acme/project' };
      const find = rows => recovery.findExistingPullRequestUrl({ ...expected, execGh: async () => ({ stdout: JSON.stringify(rows) }) });
      for (const patch of [{ state: 'CLOSED' }, { url: url + '0' }, { headRefName: 'other' }, { headRefOid: 'b'.repeat(40) }, { headRepositoryOwner: { login: 'other' } }, { baseRefName: 'other' }]) assert.equal(await find([{ ...row, ...patch }]), null);
      assert.equal(await find([row]), url);
      assert.equal(await find([row, row]), null);
    });
  }
});
