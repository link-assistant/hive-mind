/**
 * Regression coverage for issue #2625 (Cleanup Test Repositories, runs
 * 37113071084 … 37608433608).
 *
 * Ruleset 21204104 ("no-destruction-possible") adds a `deletion` rule to every
 * branch and nobody can bypass it. Every DELETE of a stale fixture branch
 * answered HTTP 422 "Repository rule violations found / Cannot delete this
 * branch", the script threw with 180 such lines, and the daily job failed
 * while doing everything the policy allows.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2625
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cleanupStaleFixtures, describeRetainedBranches, isBranchDeletionForbidden, isBranchDeletionRuleViolation } from '../src/lib/github/automation/fixtures/cleanup-task-fixtures.mjs';

const repository = 'o/r';
const ruleError = 'gh: Repository rule violations found\n\nCannot delete this branch\n\n (HTTP 422)';
const deletionRule = { type: 'deletion', ruleset_source_type: 'Repository', ruleset_source: repository, ruleset_id: 21204104 };

const scenario = ({ rules, bypass = 'never', deleteError = null, rulesError = null, requireBranchDeletion, dryRun }) => {
  const removed = new Set();
  const sha = 'a'.repeat(40);
  const calls = [];
  const warnings = [];
  const summary = [];
  const run = cleanupStaleFixtures({
    repository,
    requireBranchDeletion,
    dryRun,
    log() {},
    warn: message => warnings.push(message),
    appendSummary: text => summary.push(text),
    list: async endpoint => {
      if (endpoint.includes('/branches?')) return ['e2e/hello-world/1/agent-formal-ai', 'e2e/integration/2/claude-sonnet', 'main'].map(name => ({ name, commit: { sha } }));
      if (endpoint.includes('/pulls?')) return [{ number: 7, state: 'open', base: { ref: 'e2e/hello-world/1/agent-formal-ai' }, head: { ref: 'issue-1-solver', sha, repo: { full_name: repository } } }];
      return [{ number: 1, created_at: '2000-01-01T00:00:00Z' }];
    },
    api: async (endpoint, options = {}) => {
      calls.push({ endpoint, method: options.method || 'GET' });
      if (endpoint.includes('/commits/')) return { commit: { committer: { date: '2000-01-01T00:00:00Z' } } };
      if (endpoint.includes('/rules/branches/')) {
        if (rulesError) throw new Error(rulesError);
        return rules;
      }
      if (endpoint.endsWith('/rulesets/21204104')) return { current_user_can_bypass: bypass };
      if (options.method === 'DELETE' && deleteError) throw new Error(deleteError);
      if (options.method === 'PATCH') return { number: Number(endpoint.split('/').at(-1)), state: 'closed' };
      if (endpoint.includes('/matching-refs/')) {
        const ref = 'refs/' + endpoint.split('/matching-refs/')[1];
        return removed.has(ref) ? [[]] : [[{ ref, object: { sha } }]];
      }
      if (options.method === 'DELETE') removed.add('refs/' + endpoint.split('/refs/')[1]);
      return {};
    },
  });
  return run.then(result => ({ result, calls, warnings, summary }));
};

test('the GitHub answer for a deletion rule is recognised, nothing else is', () => {
  assert.equal(isBranchDeletionRuleViolation(ruleError), true);
  for (const message of ['HTTP 422: Reference does not exist', 'HTTP 403: Resource not accessible by integration', 'HTTP 500: Repository rule violations found: Cannot delete this branch']) {
    assert.equal(isBranchDeletionRuleViolation(message), false, message);
  }
});

test('branches protected by a deletion rule are retained without a doomed DELETE and the run succeeds', async () => {
  const { result, calls, warnings, summary } = await scenario({ rules: [deletionRule, { ...deletionRule, type: 'non_fast_forward' }] });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.retainedBranches.sort(), ['e2e/hello-world/1/agent-formal-ai', 'e2e/integration/2/claude-sonnet', 'issue-1-solver']);
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 0);
  assert.equal(calls.filter(call => call.method === 'PATCH').length, 2, 'the PR and the issue are still closed');
  assert.equal(warnings.length, 1, 'one warning per run, not one per branch');
  assert.match(warnings[0], /^::warning title=Fixture branches retained::3 fixture branch\(es\) retained/);
  assert.match(summary.join(''), /ruleset exclusion, or a bypass for the cleanup token/);
});

test('a rule that cannot be detected beforehand is still classified from the DELETE answer', async () => {
  const { result, calls } = await scenario({ rules: [], deleteError: ruleError });
  assert.deepEqual(result.errors, []);
  assert.equal(result.retainedBranches.length, 3);
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 3);
});

test('required branch deletion fails with instructions while a dry run can preview the same ruleset', async () => {
  const options = { rules: [deletionRule], requireBranchDeletion: true };
  const { result, calls, warnings } = await scenario(options);
  assert.match(warnings[0], /^::error title=Fixture branches retained::.*administrator.*ruleset exclusion/);
  assert.match(result.errors.join('\n'), /3 fixture branch\(es\) retained.*ruleset exclusion/);
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 0);
  const preview = await scenario({ ...options, dryRun: true });
  assert.deepEqual(preview.result.errors, []);
  assert.equal(preview.warnings.length, 1);
  assert.match(preview.warnings[0], /^::notice title=Fixture branches retained::.*administrator/);
  assert.equal(preview.calls.filter(call => ['PATCH', 'DELETE'].includes(call.method)).length, 0);
});

test('an unreadable rules API falls back to attempting the DELETE', async () => {
  const { result, calls } = await scenario({ rules: null, rulesError: 'HTTP 403: Resource not accessible by integration' });
  assert.deepEqual(result, { owned: result.owned, errors: [], retainedBranches: [], incomplete: false });
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 3);
});

test('a token that may always bypass the rule deletes the branches', async () => {
  const { result, calls } = await scenario({ rules: [deletionRule], bypass: 'always' });
  assert.deepEqual(result.retainedBranches, []);
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 3);
});

test('other DELETE failures remain fatal', async () => {
  const { result, warnings } = await scenario({ rules: [], deleteError: 'HTTP 503: unavailable' });
  assert.equal(warnings.length, 3);
  for (const warning of warnings) assert.match(warning, /^::error title=Fixture cleanup failed::.*HTTP 503: unavailable/);
  assert.equal(result.errors.length, 3);
  assert.deepEqual(result.retainedBranches, []);
});

test('organization rules count as binding without a readable bypass', async () => {
  assert.equal(await isBranchDeletionForbidden(repository, 'b', { api: async () => [{ type: 'deletion', ruleset_source_type: 'Organization', ruleset_id: 1 }] }), true);
  assert.equal(await isBranchDeletionForbidden(repository, 'b', { api: async () => [{ type: 'pull_request' }] }), false);
});

test('the warning stays short when hundreds of branches are retained', () => {
  const message = describeRetainedBranches(Array.from({ length: 180 }, (_, index) => `e2e/hello-world/${index}/agent`));
  assert.match(message, /^180 fixture branch\(es\)/);
  assert.match(message, /and 175 more/);
  assert.ok(message.length < 400);
});

test('fixture ownership does not spread through PR chains, reused branches or matching fork names', async () => {
  const fixture = 'e2e/hello-world/1/agent';
  const sha = 'a'.repeat(40);
  const pull = (number, base, ref, repo = repository, state = 'open') => ({ number, state, base: { ref: base }, head: { ref, sha, repo: { full_name: repo } } });
  const pulls = [
    // Neither a chain through a solver branch nor a matching fork ref makes a PR a fixture.
    pull(1, fixture, 'issue-1-shared'),
    pull(2, 'issue-1-shared', 'issue-1-unrelated'),
    pull(3, 'main', fixture, 'other/fork'),
    // Only one closed PR still owns the current tip of its solver branch.
    pull(4, fixture, 'issue-1-reused', repository, 'closed'),
    pull(5, fixture, 'issue-1-gone', repository, 'closed'),
    pull(6, fixture, 'issue-1-solver', repository, 'closed'),
    // An unrelated open PR still needs this branch.
    pull(7, fixture, 'issue-1-active'),
    pull(8, 'main', 'issue-1-active'),
    pull(9, fixture, 'main', repository, 'closed'),
  ];
  for (const order of [pulls, pulls.slice().reverse()]) {
    const removed = new Set();
    const changes = [];
    const result = await cleanupStaleFixtures({
      repository,
      log() {},
      list: async endpoint => {
        if (endpoint.includes('/branches?')) return [fixture, 'issue-1-shared', 'issue-1-active', 'issue-1-solver', 'issue-1-reused'].map(name => ({ name, commit: { sha: name === 'issue-1-reused' ? 'b'.repeat(40) : sha } }));
        if (endpoint.includes('/pulls?')) return order;
        return [];
      },
      api: async (endpoint, options) => {
        if (endpoint.includes('/commits/')) return { commit: { committer: { date: '2000-01-01T00:00:00Z' } } };
        if (options?.method === 'PATCH') {
          changes.push(endpoint);
          return { number: Number(endpoint.split('/').at(-1)), state: 'closed' };
        }
        if (endpoint.includes('/matching-refs/')) {
          const ref = 'refs/' + endpoint.split('/matching-refs/')[1];
          return removed.has(ref) ? [[]] : [[{ ref, object: { sha } }]];
        }
        if (options?.method === 'DELETE') removed.add('refs/' + endpoint.split('/refs/')[1]);
        return [];
      },
    });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(changes.sort(), ['repos/o/r/pulls/1', 'repos/o/r/pulls/7']);
    assert.deepEqual(result.owned, [fixture, 'issue-1-solver']);
  }
});

test('stale cleanup retains both PR refs after a failed or unverified closure and refuses moved tips', async () => {
  const fixture = 'e2e/integration/run/test';
  const head = 'issue-1-agent';
  const sha = 'a'.repeat(40);
  for (const mode of ['denied', 'wrong receipt', 'moved', 'unchanged after delete']) {
    const deletes = [];
    const result = await cleanupStaleFixtures({
      repository,
      log() {},
      warn() {},
      list: async endpoint => {
        if (endpoint.includes('/branches?')) return [fixture, head].map(name => ({ name, commit: { sha } }));
        if (endpoint.includes('/pulls?')) return [{ number: 7, state: 'open', base: { ref: fixture }, head: { ref: head, sha, repo: { full_name: repository } } }];
        return [];
      },
      api: async (endpoint, options = {}) => {
        if (endpoint.includes('/commits/')) return { commit: { committer: { date: '2000-01-01T00:00:00Z' } } };
        if (options.method === 'PATCH') {
          if (mode === 'denied') throw new Error('HTTP 403');
          return { number: mode === 'wrong receipt' ? 8 : 7, state: 'closed' };
        }
        if (endpoint.includes('/matching-refs/')) return [[{ ref: 'refs/' + endpoint.split('/matching-refs/')[1], object: { sha: mode === 'moved' ? 'b'.repeat(40) : sha } }]];
        if (options.method === 'DELETE') deletes.push(endpoint);
        return [];
      },
    });
    assert.equal(deletes.length, mode === 'unchanged after delete' ? 2 : 0, mode);
    assert.ok(result.errors.length, mode);
  }
});
