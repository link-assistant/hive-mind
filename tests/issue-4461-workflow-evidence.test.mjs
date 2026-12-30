/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { assessActionsForPullRequest, summarizeCheckStates, analyzeWorkflowFiles } from '../src/ci-state/index.mjs';
import { checkWorkflowsHavePRTriggers, getPullRequestTriggerContext, checkPreviousPRCommitsHadCI } from '../src/lib/github/merge/ci-signals.mjs';

const sha = 'a'.repeat(40);
const old = 'b'.repeat(40);
const workflow = name => ({ name, path: '.github/workflows/' + name });
const list = [workflow('manual.yml'), workflow('required check.yml')];
const output = stdout => ({ stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout) });
const encoded = content => Buffer.from(content).toString('base64');
const directory = cmd => cmd.includes('/workflows?ref=');
const pr = { headSha: sha, changedFiles: 2, baseRef: 'main', headRef: 'feature', headRepo: 'o/r', baseRepo: 'o/r' };

test('a stale success from a queued or running check cannot authorize a merge', () => {
  for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'invalid']) assert.equal(summarizeCheckStates([{ status, conclusion: 'success' }]).allPassed, false);
  assert.equal(summarizeCheckStates([{ status: 'completed', conclusion: 'success' }]).allPassed, true);
});

test('malformed workflow mappings and filter data cannot rule out CI', () => {
  for (const content of ['[]', 'on: {}', 'on: [42]', 'on: {push: {paths: [null]}}', 'on: {pull_request: {branches: {bad: 1}}}']) assert.equal(analyzeWorkflowFiles([{ name: 'w.yml', content }], { baseRef: 'main', changedFiles: ['src/a'] }).wouldTrigger, true, content);
});

test('disabled Actions and an incomplete or mismatched workflow probe remain blocked', async () => {
  for (const response of [null, {}, { hasPRTriggers: false, workflows: [{ name: 'checks' }] }, { hasPRTriggers: false, workflows: [], lookupFailed: true }, { hasPRTriggers: false, workflows: [], stale: true }]) {
    const result = await assessActionsForPullRequest({ owner: 'o', repo: 'r', prNumber: 1, sha, deps: { probe: async () => ({ state: 'disabled' }), getPullRequestTriggerContext: async () => ({ ...pr, headSha: response?.stale ? old : sha }), checkWorkflowsHavePRTriggers: async () => response } });
    assert.equal(result.blocker?.type, 'actions_disabled');
  }
});

test('individual workflow fetch failures and malformed content cannot prove an empty trigger inventory', async () => {
  for (const broken of [null, '', 'garbage', encoded('on: [broken'), encoded('[]')]) {
    const read = async cmd => {
      if (directory(cmd)) return output(list);
      if (cmd.includes('/manual.yml')) return output(encoded('on: workflow_dispatch'));
      if (broken === null) throw new Error('private-canary');
      return output(broken);
    };
    const result = await checkWorkflowsHavePRTriggers('o', 'r', false, sha, null, read);
    assert.equal(result.lookupFailed, true);
    assert.equal(result.hasPRTriggers, true);
    assert.doesNotMatch(JSON.stringify(result), /private-canary/);
  }
  const read = async cmd => (directory(cmd) ? output(list) : output(encoded(cmd.includes('required%20check.yml') ? 'on: pull_request' : 'on: workflow_dispatch')));
  assert.deepEqual(
    (await checkWorkflowsHavePRTriggers('o', 'r', false, sha, null, read)).workflows.map(item => item.name),
    ['required check.yml']
  );
});

test('changed file filters need a complete distinct list and a stable PR head', async () => {
  for (const [names, count, moved] of [
    [['a', 'a'], 2, false],
    [['a'], 2, false],
    [['a', 'b'], 1, false],
    [['a', 'b'], null, false],
    [['a', 'b'], 2, true],
    [['a', 'b'], 2, false],
  ]) {
    let reads = 0;
    const read = async cmd => (cmd.includes('/files?') ? output(names.map(name => JSON.stringify(name)).join('\n')) : output({ ...pr, changedFiles: count, headSha: ++reads > 1 && moved ? old : sha }));
    const context = await getPullRequestTriggerContext('o', 'r', 1, false, read);
    assert.deepEqual(context?.changedFiles ?? null, !moved && count === 2 && new Set(names).size === 2 ? names : null);
  }
});

test('history uses every commit page, validates prior run heads and preserves unavailable evidence', async () => {
  for (const outcome of ['denied', 'stale', 'empty', 'found']) {
    const read = async cmd => {
      if (cmd.includes('/commits')) {
        assert.match(cmd, /--paginate --jq/);
        return output(old + '\n' + sha + '\n');
      }
      if (outcome === 'denied') throw new Error('denied');
      const rows = outcome === 'empty' ? [] : [{ head_sha: outcome === 'stale' ? sha : old, id: 1, name: 'checks', status: 'completed' }];
      return output([{ total_count: rows.length, workflow_runs: rows }]);
    };
    const result = await checkPreviousPRCommitsHadCI('o', 'r', 1, sha, false, read);
    assert.equal(Boolean(result.lookupFailed), ['denied', 'stale'].includes(outcome));
    assert.equal(result.hadPreviousCI, outcome === 'found');
  }
});

test('directory globstars match newline-bearing filenames without splitting them into separate paths', () => {
  assert.equal(analyzeWorkflowFiles([{ name: 'w.yml', content: 'on: {push: {paths: ["src/**"]}}' }], { changedFiles: ['src/a\nb'] }).wouldTrigger, true);
});

test('incomplete workflow lists and unknown workflow states never prove a repository has no active CI', async () => {
  const { workflowInventory } = await import('../src/ci-state/lib/provider.mjs');
  const row = { name: 'CI', path: '.github/workflows/ci.yml', id: 1, state: 'active' };
  for (const pages of [[], [{}], [{ total_count: 1, workflows: [] }], [{ total_count: 1, workflows: [{ ...row, state: 'new' }] }], [{ total_count: 2, workflows: [row, row] }]]) assert.throws(() => workflowInventory(pages, 'o/r'));
  assert.deepEqual(workflowInventory([{ total_count: 1, workflows: [row] }], 'o/r'), [row]);
});

test('a missing PR context cannot waive disabled Actions by inspecting the default branch', async () => {
  const result = await assessActionsForPullRequest({ owner: 'o', repo: 'r', prNumber: 1, deps: { probe: async () => ({ state: 'disabled' }), getPullRequestTriggerContext: async () => null, checkWorkflowsHavePRTriggers: async () => ({ hasPRTriggers: false, workflows: [] }) } });
  assert.equal(result.blocker?.type, 'actions_disabled');
});
