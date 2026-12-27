// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { findStuckDependabotPullRequests } from '../src/lib/github/automation/dependabot-health.mjs';

const config = parse(readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8'));
const pull = { state: 'open', number: 4245, user: { login: 'dependabot[bot]' }, created_at: '2026-12-07T15:38:01Z', title: 'Bump the "all-dependencies" group with 1 update across multiple ecosystems', head: { ref: 'dependabot/all_dependencies-92a3611f03' } };
const now = Date.parse('2026-12-22T20:46:42Z');
const check = (candidate, options = {}) => findStuckDependabotPullRequests([candidate], { now, config, ...options });

test('an obsolete multi-ecosystem group is visible but cannot block its replacement groups', () => {
  const retired = [];
  assert.deepEqual(check(pull, { onRetired: number => retired.push(number) }), []);
  assert.deepEqual(retired, [4245]);
  assert.equal(check({ ...pull, body: 'Dependabot is rebasing this PR'.repeat(3) }).length, 1);
  assert.equal(check({ ...pull, head: { ref: 'dependabot/all_dependencies-new-group' } }).length, 1);
  assert.equal(check(pull, { config: { ...config, 'multi-ecosystem-groups': { 'all-dependencies': {} } } }).length, 1);
});

test('open active, individual and unrecognized updates remain subject to the deadline', () => {
  for (const title of ['Bump the npm-dependencies group in / with 2 updates', 'Bump yaml from 2 to 3', 'edited title']) {
    assert.equal(check({ ...pull, title }).length, 1);
  }
  assert.equal(check({ ...pull, head: { ref: 'dependabot/npm_and_yarn/another-group' } }).length, 1);
});

test('the 14-day deadline uses elapsed time and rejects malformed timestamps', () => {
  const candidate = { ...pull, title: 'Bump yaml' };
  const deadline = Date.parse(pull.created_at) + 14 * 86400000;
  assert.equal(check(candidate, { now: deadline }).length, 0);
  assert.equal(check(candidate, { now: deadline + 1 }).length, 1);
  assert.throws(() => check({ ...candidate, created_at: 'unknown' }), /created_at/);
});

test('marking a PR ready cannot cancel its in-flight health check', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/dependabot-health.yml', import.meta.url), 'utf8'));
  const { concurrency } = workflow.jobs['stuck-pull-requests'];
  assert.match(concurrency.group, /github\.event\.action == 'synchronize' && github\.ref\) \|\| github\.run_id/u);
  assert.match(concurrency['cancel-in-progress'], /github\.event\.action == 'synchronize'/u);
});
