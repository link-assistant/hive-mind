#!/usr/bin/env node
/**
 * @hive-mind-test-suite default
 * @see https://github.com/link-assistant/hive-mind/issues/4071
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

const issueNumber = 1580;
const activeBranch = 'issue-1580-ffffffffffff';
const otherActiveBranch = 'issue-1580-eeeeeeeeeeee';
const leftoverBranch = 'issue-1580-aaaaaaaaaaaa';
const owner = 'test-owner';
const repo = 'test-repo';
const activePr = { number: 1581, headRefName: activeBranch, state: 'OPEN', isDraft: true, createdAt: new Date().toISOString() };

process.env.HIVE_MIND_AUTO_CONTINUE_AGE_HOURS = '24';

let runGh;
function fakeDollar(strings, ...values) {
  return Array.isArray(strings) ? runGh(String.raw({ raw: strings }, ...values)) : fakeDollar;
}

globalThis.use = async name => {
  const packageName = name.replace(/@\d[^/]*$/, '');
  if (packageName === 'command-stream') return { $: fakeDollar };
  return import(packageName);
};

const { processAutoContinueForIssue } = await import('../src/lib/github/solve/auto-continue.mjs');

async function resolveIssue({ branches, prs, markers }) {
  const branchLookups = [];
  const unexpectedCommands = [];
  const json = data => ({ code: 0, stdout: JSON.stringify(data), stderr: '' });
  runGh = command => {
    if (command.startsWith(`gh api --paginate repos/${owner}/${repo}/branches `)) {
      return { code: 0, stdout: branches.join('\n'), stderr: '' };
    }
    if (command.includes(`linked:issue-${issueNumber}`)) return json([]);
    if (command.includes('--state open')) return json(prs);
    const markerProbe = command.match(/\/contents\/(CLAUDE\.md|\.gitkeep)\?ref=(.+)$/);
    if (markerProbe) {
      const [, marker, branch] = markerProbe;
      return { code: markers[branch] === marker ? 0 : 1, stdout: '', stderr: '' };
    }
    const branchLookup = command.match(/ --head (\S+) --state all /);
    if (branchLookup) {
      const [, branch] = branchLookup;
      branchLookups.push(branch);
      return json(prs.filter(pr => pr.headRefName === branch).map(({ number, state }) => ({ number, state })));
    }
    unexpectedCommands.push(command);
    return { code: 1, stdout: '', stderr: '' };
  };

  const result = await processAutoContinueForIssue({ autoContinue: true, fork: false, verbose: false }, true, issueNumber, owner, repo);
  assert.deepEqual(unexpectedCommands, []);
  return { result, branchLookups };
}

test('a young placeholder PR is reused without creating a duplicate', { timeout: 5000 }, async () => {
  const { result, branchLookups } = await resolveIssue({ branches: [activeBranch], prs: [activePr], markers: { [activeBranch]: '.gitkeep' } });

  assert.deepEqual(result, { isContinueMode: true, prNumber: activePr.number, prBranch: activeBranch, issueNumber });
  assert.deepEqual(branchLookups, []);
});

test('multiple open PRs take precedence over leftover branches in number order', { timeout: 5000 }, async () => {
  const { result, branchLookups } = await resolveIssue({
    branches: [otherActiveBranch, activeBranch, leftoverBranch],
    prs: [activePr, { ...activePr, number: 1582, headRefName: otherActiveBranch }],
    markers: { [activeBranch]: '.gitkeep', [otherActiveBranch]: 'CLAUDE.md' },
  });

  assert.deepEqual(result, { isContinueMode: true, prNumber: activePr.number, prBranch: activeBranch, issueNumber });
  assert.deepEqual(branchLookups, []);
});

test('the PR search can still resume an older placeholder PR', { timeout: 5000 }, async () => {
  const createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  const { result, branchLookups } = await resolveIssue({ branches: [activeBranch], prs: [{ ...activePr, createdAt }], markers: { [activeBranch]: 'CLAUDE.md' } });

  assert.deepEqual(result, { isContinueMode: true, prNumber: activePr.number, prBranch: activeBranch, issueNumber });
  assert.deepEqual(branchLookups, []);
});

test('the PR search can still resume a young PR after its placeholders are removed', { timeout: 5000 }, async () => {
  const { result, branchLookups } = await resolveIssue({ branches: [activeBranch], prs: [activePr], markers: {} });

  assert.deepEqual(result, { isContinueMode: true, prNumber: activePr.number, prBranch: activeBranch, issueNumber });
  assert.deepEqual(branchLookups, []);
});

test('an interrupted branch PR lookup never authorizes reuse or creation', async () => {
  runGh = command => {
    if (command.includes('/branches ')) return { code: 0, stdout: activeBranch };
    if (command.includes('--state all')) return { code: 0, stdout: '[]', signal: 'SIGTERM' };
    return { code: 0, stdout: '[]' };
  };
  await assert.rejects(processAutoContinueForIssue({ autoContinue: true }, true, issueNumber, owner, repo), /branch pull requests/i);
});

test('deferred-work checks read every page and distinguish missing patches from clean text', async () => {
  const { collectDeferredWorkSources } = await import('../src/lib/github/solve/keep-working.mjs');
  const lookup = files => {
    runGh = command => ({ code: 0, stdout: command.includes('/files ') ? JSON.stringify(files) : 'Description' });
    return collectDeferredWorkSources({ owner, repo, prNumber: 1 });
  };
  const file = { filename: 'todo.md', status: 'modified', additions: 1 };
  const sources = await lookup([[], [{ ...file, patch: '@@ -0,0 +1 @@\n+Follow-up' }]]);
  assert.equal(sources.at(-1).text, 'Follow-up');
  for (const pages of [[], [[file]], [{ message: 'error' }]]) await assert.rejects(lookup(pages), /incomplete/i);
});

test('an interrupted git status cannot certify a clean checkout', async () => {
  const { checkUncommittedChanges } = await import('../src/lib/github/solve/preparation.mjs');
  const messages = [];
  await checkUncommittedChanges({ argv: {}, log: async msg => messages.push(msg), $: () => async () => ({ code: 0, stdout: '', signal: 'SIGTERM' }) });
  assert.match(messages.join('\n'), /could not check git status/i);
  assert.doesNotMatch(messages.join('\n'), /no uncommitted changes/i);
});

test('finalize stops before a restart on an interrupted pull', async () => {
  const { runAutoEnsureRequirements } = await import('../src/lib/github/solve/auto-ensure.mjs');
  const commands = [];
  runGh = command => {
    commands.push(command);
    return command.startsWith('git pull') ? { code: 0, signal: 'SIGTERM', stdout: '', stderr: '' } : { code: 0, stdout: 'CLEAN' };
  };
  await assert.rejects(runAutoEnsureRequirements({ owner, repo, prNumber: 1, branchName: activeBranch, argv: { finalize: 1 } }), /git pull failed/);
  assert.equal(commands.length, 2);
});
