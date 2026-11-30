/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractIssueBranchNumber, matchesIssuePattern } from '../src/issue-branch-name.lib.mjs';
import { getActiveDevelopmentLogFinalizer, setActiveDevelopmentLogFinalizer } from '../src/development-log.finalize.lib.mjs';
import { checkIssueBranchBeforeOpeningPullRequest, exitForOccupiedIssueBranch, listIssueBranches, pushInitialIssueBranch, selectIssueBranch } from '../src/solve.issue-branch.lib.mjs';

const issueNumber = 4205;
const headRepository = 'owner/repo';
const canonical = 'issue-4205';
const legacy = 'issue-4205-1234abcd';
const suffixed = 'issue-4205-12345678abcd';
const pullRequest = (branch, state = 'closed', number = 1) => ({ branch, state, number, repository: headRepository, url: `https://github.com/${headRepository}/pull/${number}` });
const select = ({ branches = [], openPullRequests = [], history = {} } = {}) => selectIssueBranch({ issueNumber, headRepository, branches, openPullRequests, getHistory: async branch => history[branch] || [] });

test('uses the canonical head and recognizes both generations of suffixed heads', async () => {
  for (const branch of [canonical, legacy, suffixed]) {
    assert.equal(matchesIssuePattern(branch, issueNumber), true);
    assert.equal(extractIssueBranchNumber(branch), String(issueNumber));
  }
  for (const branch of ['issue-42050', 'issue-42050-1234abcd', 'issue-4205/feature', 'issue-4205-1234']) {
    assert.equal(matchesIssuePattern(branch, issueNumber), false);
  }
  assert.deepEqual(await select(), { branch: canonical, newBranch: true });
});

test('an open PR wins over an orphan, then canonical and older suffixed orphans are reused', async () => {
  const open = pullRequest(suffixed, 'open');
  assert.deepEqual(await select({ branches: [canonical, legacy], openPullRequests: [open] }), { branch: suffixed, pullRequest: open });
  assert.deepEqual(await select({ branches: [suffixed, canonical, legacy] }), { branch: canonical, pullRequest: null });
  const history = { [canonical]: [pullRequest(canonical)], [legacy]: [pullRequest(legacy)] };
  assert.deepEqual(await select({ branches: [legacy, suffixed, canonical], history }), { branch: suffixed, pullRequest: null });
  assert.deepEqual(await select({ branches: [legacy] }), { branch: legacy, pullRequest: null });
  assert.deepEqual(await select({ history: { [canonical]: [pullRequest(canonical, 'open')] } }), { branch: canonical, pullRequest: pullRequest(canonical, 'open') });
});

test('closed PR history retires deleted heads and concurrent selections converge', async () => {
  const history = { [canonical]: [pullRequest(canonical)] };
  const [first, concurrent] = await Promise.all([select({ history }), select({ history })]);
  assert.match(first.branch, /^issue-4205-[a-f0-9]{12}$/);
  assert.equal(first.newBranch, true);
  assert.deepEqual(first, concurrent);
  history[first.branch] = [pullRequest(first.branch, 'closed', 2)];
  const next = await select({ history });
  assert.match(next.branch, /^issue-4205-[a-f0-9]{12}$/);
  assert.notEqual(next.branch, first.branch);
  assert.equal(next.newBranch, true);
  assert.deepEqual(await select({ history, branches: [next.branch] }), { branch: next.branch, pullRequest: null });
});

test('fresh ref lookups are scoped and revalidate additions and deletions even with a warm cache', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'hive-issue-refs-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const ok = (etag, heads) => ({ code: 0, stdout: `HTTP/2 200 OK\r\nETag: ${etag}\r\n\r\n${JSON.stringify(heads.map(branch => ({ ref: `refs/heads/${branch}` })))}` });
  const responses = [ok('W/"deadbeef"', [canonical, 'issue-42050']), { code: 1, stdout: 'HTTP/2 304 Not Modified\r\n\r\n' }, ok('"cafe"', [legacy, suffixed, 'issue-4205-metadata']), ok('"f00d"', []), { code: 1, stdout: '', stderr: 'network unavailable' }];
  const calls = [];
  const $ =
    () =>
    (segments, ...values) => {
      calls.push({ segments: segments.join(''), values });
      return responses.shift();
    };
  const list = ({ repository = headRepository, number = issueNumber } = {}) => listIssueBranches({ $, cacheDir, repository, issueNumber: number });

  assert.deepEqual(await list(), [canonical]);
  assert.deepEqual(await list(), [canonical]);
  assert.deepEqual(await list(), [legacy, suffixed]);
  assert.deepEqual(await list({ repository: 'other/repo', number: 420 }), []);
  await assert.rejects(list(), /network unavailable/);
  assert.deepEqual(
    calls.map(call => call.values),
    [['repos/owner/repo/git/matching-refs/heads/issue-4205'], ['repos/owner/repo/git/matching-refs/heads/issue-4205', 'If-None-Match: W/"deadbeef"'], ['repos/owner/repo/git/matching-refs/heads/issue-4205', 'If-None-Match: W/"deadbeef"'], ['repos/other/repo/git/matching-refs/heads/issue-420'], ['repos/owner/repo/git/matching-refs/heads/issue-4205', 'If-None-Match: "cafe"']]
  );
});

test('an open or retired PR discovered during setup prevents further publication', async () => {
  for (const state of ['open', 'closed']) {
    const row = pullRequest(canonical, state);
    const $ = () => () => ({ code: 0, stdout: JSON.stringify(row) });
    const result = await checkIssueBranchBeforeOpeningPullRequest({ $, repository: headRepository, headRepository, branch: canonical });
    assert.deepEqual(result, { [state === 'open' ? 'occupiedPr' : 'retiredPr']: row });
    setActiveDevelopmentLogFinalizer(() => assert.fail('exit must never publish to the occupied branch'));
    await exitForOccupiedIssueBranch({
      async safeExit(code, reason, { skipPreExit }) {
        assert.equal(getActiveDevelopmentLogFinalizer(), null);
        assert.equal(skipPreExit, true);
        assert.equal(code, state === 'open' ? 6 : 1);
        assert.match(reason, /pull request #1/i);
      },
      pullRequest: result.occupiedPr,
      retired: result.retiredPr,
      branch: canonical,
    });
  }
});

test('the initial push cannot overwrite or fast-forward a branch published during setup', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hive-issue-branch-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const $ =
    ({ cwd }) =>
    (segments, ...values) => {
      const args = segments.reduce(
        (all, segment, i) => [
          ...all,
          ...segment
            .trim()
            .split(/\s+/)
            .filter(word => word && word !== '2>&1'),
          ...(i < values.length ? [values[i]] : []),
        ],
        []
      );
      const result = spawnSync(args[0], args.slice(1), { cwd, encoding: 'utf8' });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };
  git(root, 'init', '--bare', remote);
  git(root, 'init', '-b', canonical, work);
  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'config', 'user.email', 'test@example.invalid');
  git(work, 'config', 'user.name', 'Test');
  git(work, 'commit', '--allow-empty', '-m', 'First session');
  const first = git(work, 'rev-parse', 'HEAD');
  const push = expectedHead => pushInitialIssueBranch({ $, tempDir: work, branchName: canonical, expectedHead });
  assert.equal((await push()).pushResult.code, 0);
  assert.equal(git(work, 'rev-parse', '--abbrev-ref', '@{upstream}'), `origin/${canonical}`);
  assert.equal((await push()).branchClaimed, true, 'Git can report an up-to-date push when the other writer published the same commit');
  git(work, 'commit', '--allow-empty', '-m', 'Concurrent session');
  const conflict = await push();
  assert.equal(conflict.branchClaimed, true);
  assert.notEqual(conflict.pushResult.code, 0);
  assert.equal(git(remote, 'rev-parse', canonical), first);

  const orphanUpdate = await push(first);
  const second = git(work, 'rev-parse', 'HEAD');
  assert.equal(orphanUpdate.pushResult.code, 0, 'a known orphan can be fast-forwarded');
  assert.equal(git(remote, 'rev-parse', canonical), second);
  git(work, 'commit', '--allow-empty', '-m', 'Another concurrent session');
  const third = git(work, 'rev-parse', 'HEAD');
  assert.equal((await push(first)).branchClaimed, true, 'a stale lease on an orphan cannot advance it');
  assert.equal(git(remote, 'rev-parse', canonical), second);

  git(work, 'checkout', '--detach', first);
  await assert.rejects(push(second), /would not fast-forward/);
  assert.equal(git(remote, 'rev-parse', canonical), second);
  git(work, 'checkout', '--detach', third);
  git(work, 'push', 'origin', '--delete', canonical);
  assert.equal((await push(second)).branchClaimed, true, 'a removed orphan must be rediscovered before publication');
});
