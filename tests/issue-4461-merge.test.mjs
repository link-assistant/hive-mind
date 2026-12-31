// @hive-mind-test-suite default,pr-essential
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findMergePrerequisiteDeclarations } from '../src/lib/github/merge/merge-prerequisites.mjs';
import { createReviewGate, resolveReviewGateOptions } from '../src/lib/github/merge/auto-merge-review-gate.mjs';
import { buildAutoMergeBlockedComment } from '../src/lib/automation/automation-stop-reporting.mjs';

const body = readFileSync(new URL('./fixtures/issue-4461/template-85.txt', import.meta.url), 'utf8');
const target = { owner: 'link-foundation', repo: 'cpp-ai-driven-development-pipeline-template', prNumber: 85, issueNumber: 84 };
const names = text => findMergePrerequisiteDeclarations(text, { ...target, selfNumbers: [85, 84] }).flatMap(d => d.references.map(r => r.repo + '#' + r.number));
const local = n => target.repo + '#' + n;

test('template 85 scopes dependencies to their reference, independent of closing lines', () => {
  for (const text of [body, body.replace('affected prerequisites', 'affected jobs'), body.replace('Fixes #83', ''), '### CI prerequisites (#83)', '- [x] Depends on #83', '> Depends on #83', '“Depends on #83” is an example.', 'Example: "Depends on #83".', 'See #83. The runner depends on #88.', 'CI is blocked by #83.', 'Depends on https://docs.example.org/#83', 'Depends on https://gitlab.com/docs/guides/#83', 'Depends on https://bitbucket.org/team/repo/src/main/#83', 'Depends on https://docs.example.org/?url=https://github.com/other/lib/pull/83', 'Prerequisites for #83 include a working daemon.', 'Not blocked by #83', 'Depends on [docs #83](https://docs.example.org/jobs#83)', 'Fixes #83 and tracks #81. The CI job needs prerequisites.', 'Keep this PR unmerged. Do not merge.']) {
    assert.deepEqual(findMergePrerequisiteDeclarations(text, { ...target, selfNumbers: [85, 84] }), [], text.slice(0, 75));
  }
  for (const [text, expected] of [
    ['This pull request is dependent on #12', [local(12)]],
    ['Depends on #12', [local(12)]],
    ['Fixes #83. Do not merge. Depends on #12 and #13, see #14.', [local(12), local(13)]],
    ['Fixes #83, but depends on #12; blocked by #15.', [local(12), local(15)]],
    ['- [ ] **Prerequisite:** [upstream #83](https://github.com/other/lib/pull/85) (see #82)', ['lib#85']],
    ['#83 is a sub-issue. Merge other/lib#84 first. See #80.', ['lib#84']],
    ['Depends on #84, other/lib#84 and #85.', ['lib#84']],
    ['Fixes #83. #83 must be merged first.', [local(83)]],
    ['Do not merge until #13 lands. #14 tracks the rollout.', [local(13)]],
    ['See #83. This PR depends on #12, but not #13.', [local(12)]],
    ['Depends on #12. No prerequisites for #83.', [local(12)]],
  ])
    assert.deepEqual(names(text), expected, text);
});

async function decide(argv, description, summary = '') {
  const reads = [];
  const commandRunner = async (strings, ...values) => {
    const command = String.raw(strings, ...values);
    reads.push(command);
    const data = command.endsWith('/pulls/85') ? { body: description } : command.includes('--paginate --slurp') ? [[], [{ body: '## Working session summary\n' + summary }]] : { state: 'open' };
    return { code: 0, stdout: JSON.stringify(data) };
  };
  const gate = createReviewGate({ ...target, commandRunner, options: resolveReviewGateOptions(argv) });
  const blockers = gate.holdsAsMergeBlockers(await gate.collectHolds({ alreadyReported: [] }));
  return { reads, blockers, notice: buildAutoMergeBlockedComment({ blockers, issueNumber: 84 }) };
}
test('all solve modes accept the full template and preserve explicit dependency policy', async () => {
  for (const mode of ['autoMerge', 'autoRestartUntilMergeable', 'autoInputUntilMergeable']) {
    const argv = { [mode]: true };
    for (const summary of ['', 'Do not merge. Keep this PR unmerged.', body]) {
      const result = await decide(argv, body, summary);
      assert.deepEqual(result.blockers, []);
      assert.equal(result.reads.length, 2);
    }
    const held = await decide(argv, body, 'Do not merge. Depends on #12');
    assert.equal(held.blockers.length, 1);
    assert.match(held.notice, /1 (?:declared )?merge prerequisite is/);
    assert.doesNotMatch(held.notice, /reopen|manually|all merge requirements|is ready|\(s\)/i);
    assert.deepEqual((await decide({ ...argv, checkMergePrerequisites: false }, body, 'Depends on #12')).reads, []);
  }
});

test('merge, squash and rebase use the checked Template revision and re-evaluate real prerequisites', { timeout: 30000 }, async () => {
  const { mkdtemp, writeFile, readFile, symlink, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { mergePullRequest } = await import('../src/lib/github/merge/merge.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'template-85-'));
  const before = { ...process.env };
  const repo = target.owner + '/' + target.repo;
  const root = 'repos/' + repo;
  const sha = '343a87357bce44d4819ee3ed8685f37814461d8e';
  const issue = n => ({ number: n, state: 'open', title: 'Issue ' + n, body: '', created_at: '2020-01-01T00:00:00Z', html_url: 'https://github.com/' + repo + '/issues/' + n });
  const children = [80, 81, 82, 83];
  const pr = { number: 85, body, head: { sha, ref: 'issue-84-example' }, base: { ref: 'main' }, created_at: '2021-01-01T00:00:00Z', html_url: 'https://github.com/' + repo + '/pull/85' };
  const data = { [root]: { default_branch: 'main' }, [root + '/pulls/85']: pr, [root + '/issues/85/comments']: [[]], [root + '/issues/84/sub_issues']: [children.map(issue)], graphql: [{ data: { repository: { pullRequest: { closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [84, ...children].map(number => ({ number, repository: { nameWithOwner: repo } })) } } } } }] };
  for (const n of [84, ...children, 12]) data[root + '/issues/' + n] = issue(n);
  for (const n of children) data[root + '/issues/' + n + '/sub_issues'] = [[]];
  data.afterMerge = { [root + '/pulls/85']: { ...pr, state: 'closed', merged: true, merge_commit_sha: 'b'.repeat(40) } };
  for (const n of [84, ...children]) data.afterMerge[root + '/issues/' + n] = { ...issue(n), state: 'closed', state_reason: 'completed' };
  try {
    await symlink(new URL('../experiments/issue-2335/gh-fixture.mjs', import.meta.url), join(dir, 'gh'));
    Object.assign(process.env, { PATH: dir + ':' + before.PATH, ISSUE_2335_GH_FIXTURE: join(dir, 'fixture'), ISSUE_2335_GH_CALLS: join(dir, 'calls') });
    const invoke = async options => {
      await writeFile(process.env.ISSUE_2335_GH_FIXTURE, JSON.stringify(data));
      await writeFile(process.env.ISSUE_2335_GH_CALLS, '');
      const result = await mergePullRequest(target.owner, target.repo, 85, { issueNumber: 84, checkedHeadSha: sha, requirementsReport: false, autoCloseLinkedIssues: false, closeCompletedParents: false, ...options });
      const calls = (await readFile(process.env.ISSUE_2335_GH_CALLS, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      const merges = calls.filter(args => args[0] === 'pr' && args[1] === 'merge');
      return { result, merges };
    };
    for (const mergeMethod of ['merge', 'squash', 'rebase']) {
      const { result, merges } = await invoke({ mergeMethod });
      assert.equal(result.success, true, JSON.stringify(result));
      assert.equal(result.issueClosing.alreadyClosed.length, 5);
      assert.deepEqual(result.unclosedIssues, []);
      assert.equal(merges.length, 1);
      assert.ok(merges[0].includes('--' + mergeMethod));
      assert.ok(merges[0].includes(sha));
    }
    pr.body = body + '\nDepends on #12.';
    const held = await invoke({});
    assert.deepEqual(held.merges, []);
    assert.equal(held.result.category, 'merge_prerequisite');
    assert.equal((await invoke({ checkMergePrerequisites: false })).result.success, true);
    data[root + '/issues/12'].state = 'closed';
    assert.equal((await invoke({})).result.success, true);
    data[root + '/issues/85/comments'] = [[], [{ body: '## Working session summary\nDepends on #83' }]];
    assert.deepEqual((await invoke({})).merges, []);
    data[root + '/issues/85/comments'] = [];
    assert.deepEqual((await invoke({})).merges, []);
  } finally {
    for (const key of ['PATH', 'ISSUE_2335_GH_FIXTURE', 'ISSUE_2335_GH_CALLS'])
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    await rm(dir, { recursive: true, force: true });
  }
});
