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

test('the health command rejects partial or duplicated PRs before reporting a green run', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'stuck-pr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, 'gh'),
    `#!/bin/sh
case "$*" in
  "api repos/o/r/pulls?state=open&per_page=100 --method GET --paginate --slurp") printf '%s' "$PAGES" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 }
  );
  const run = pages => promisify(execFile)(process.execPath, ['scripts/dependabot-health.mjs'], { env: { ...process.env, PATH: dir + ':' + process.env.PATH, GITHUB_REPOSITORY: 'o/r', PAGES: JSON.stringify(pages) } });
  const other = { state: 'open', number: 12, user: { login: 'someone' } };
  assert.match((await run([[other]])).stdout, /0 open Dependabot/);
  for (const row of [{ message: 'private diagnostic' }, { ...other, user: null }, other, { ...other, number: 13, errors: [{}] }, { ...pull, state: 'unexpected' }, pull]) {
    await assert.rejects(run([[other], [row]]), error => /Incomplete open pull request inventory/.test(error.stderr) && !error.stderr.includes('private diagnostic') && !error.stdout.includes('0 stuck'));
  }
  await assert.rejects(run([[other], [{ ...pull, body: 'Dependabot is rebasing this PR'.repeat(3), html_url: 'https://github.com/o/r/pull/4245' }]]), error => error.stdout.includes('1 stuck') && error.stderr.includes('#4245'));
});

test('the health workflow distinguishes pull request fixtures from scheduled reads', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/dependabot-health.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs['stuck-pull-requests'];
  assert.equal(job['timeout-minutes'], 10);
  assert.deepEqual(job.permissions, { contents: 'read', 'pull-requests': 'read' });
  const policy = job.steps.find(step => step.run?.startsWith('node --test'));
  const report = job.steps.find(step => step.run === 'node scripts/dependabot-health.mjs');
  assert.equal(policy.if, "github.event_name == 'pull_request'");
  assert.equal(report.if, "github.event_name != 'pull_request'");
  assert.equal(report['continue-on-error'], undefined);
});
