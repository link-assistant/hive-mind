/**
 * @hive-mind-test-suite default
 * @see https://github.com/link-assistant/hive-mind/issues/4071
 * @see https://github.com/link-assistant/hive-mind/issues/4205
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

const issueNumber = 1580;
const owner = 'test-owner';
const repo = 'test-repo';
const repository = `${owner}/${repo}`;
const activePr = { number: 1581, branch: 'issue-1580-ffffffffffff', repository, state: 'open', isDraft: true, createdAt: new Date().toISOString() };

let runGh;
function fakeDollar(strings, ...values) {
  return Array.isArray(strings) ? runGh(String.raw({ raw: strings }, ...values)) : fakeDollar;
}

globalThis.use = async name => {
  const packageName = name.replace(/@\d[^/]*$/, '');
  if (packageName === 'command-stream') return { $: fakeDollar };
  return import(packageName);
};

const { processAutoContinueForIssue } = await import('../src/solve.auto-continue.lib.mjs');

async function resolveIssue({ autoContinue = true, prs = [activePr] } = {}) {
  runGh = command => {
    assert.match(command, /pulls\?state=open/);
    return { code: 0, stdout: prs.map(pr => JSON.stringify(pr)).join('\n'), stderr: '' };
  };
  return await processAutoContinueForIssue({ autoContinue, fork: false, verbose: false }, true, issueNumber, owner, repo);
}

test('continues the open PR even while it is a young draft', async () => {
  assert.deepEqual(await resolveIssue(), { isContinueMode: true, prNumber: activePr.number, prBranch: activePr.branch, issueNumber });
});

test('prefers the canonical open head over a suffixed head', async () => {
  const canonical = { ...activePr, number: 1582, branch: 'issue-1580' };
  assert.deepEqual(await resolveIssue({ prs: [activePr, canonical] }), { isContinueMode: true, prNumber: canonical.number, prBranch: canonical.branch, issueNumber });
});

test('CI sees an occupied issue with continuation disabled', async () => {
  assert.deepEqual(await resolveIssue({ autoContinue: false }), { isContinueMode: false, issueNumber, occupiedPr: activePr });
});
