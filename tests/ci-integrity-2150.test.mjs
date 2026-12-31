#!/usr/bin/env node
/**
 * CI integrity contracts for issue #2150.
 *
 * @hive-mind-test-suite default
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workflow = readFileSync('.github/workflows/release.yml', 'utf8').replaceAll('\r\n', '\n');
const cleanupWorkflow = readFileSync('.github/workflows/cleanup-test-repos.yml', 'utf8').replaceAll('\r\n', '\n');
const securityWorkflow = readFileSync('.github/workflows/security.yml', 'utf8').replaceAll('\r\n', '\n');
const verifyLogScript = readFileSync('scripts/verify-log-file-contents.sh', 'utf8').replaceAll('\r\n', '\n');

const listWorkflowJobs = source => {
  const jobsBody = source.slice(source.indexOf('\njobs:\n'));
  return Array.from(jobsBody.matchAll(/^ {2}([a-zA-Z0-9_-]+):\s*$/gm), match => match[1]);
};

const getJobBlock = (source, jobName) => {
  const lines = source.split('\n');
  const start = lines.findIndex(line => line === `  ${jobName}:`);
  const end = lines.findIndex((line, index) => index > start && /^ {2}[a-zA-Z0-9_-]+:\s*$/.test(line));
  return start < 0 ? '' : lines.slice(start, end < 0 ? lines.length : end).join('\n');
};

const listNeededJobs = jobBlock => {
  const lines = jobBlock.split('\n');
  const start = lines.findIndex(line => line === '    needs:');
  const needed = [];
  for (const line of lines.slice(start + 1)) {
    const match = line.match(/^ {6}- ([a-zA-Z0-9_-]+)$/);
    if (!match) break;
    needed.push(match[1]);
  }
  return needed;
};

const jobs = listWorkflowJobs(workflow);
const gate = getJobBlock(workflow, 'pipeline-status');

assert.ok(jobs.length > 10, 'release workflow jobs were parsed');
assert.match(gate, / {4}if: always\(\)/, 'terminal status gate must run after failures and cancellations');
assert.match(gate, /NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/, 'terminal gate receives every dependency result');
assert.match(gate, /REQUIRED_SUCCESS_JOBS: >-\s+.*'detect-changes' .*'detect-changes release-preflight'/);
assert.match(gate, /inputs.build_docker && 'docker-pr-check docker-coolify-check'/);
assert.doesNotMatch(gate, /custom-codex-build/);
assert.deepEqual(listNeededJobs(gate).sort(), jobs.filter(job => job !== 'pipeline-status').sort(), 'terminal gate observes every other release job');

assert.match(gate, /REQUIRED_SUCCESS_JOBS: >-[\s\S]*?\n +lint\n/);
const lint = getJobBlock(workflow, 'lint');
assert.doesNotMatch(lint, /^ {4}if:/m);
assert.match(lint, /run: node scripts\/check-bot-blocking\.mjs/);
for (const job of ['release', 'instant-release']) assert.match(getJobBlock(workflow, job), /needs\.lint\.result == 'success'/);
const fixtureGuard = readFileSync('.github/workflows/bot-lint-fixtures.yml', 'utf8');
assert.match(fixtureGuard, /branches: \['e2e\/\*\*'\]/);
assert.match(fixtureGuard, /run: node scripts\/check-bot-blocking\.mjs/);

// Issue #4025: Links, Security and Workflows had no status gate, so a job
// killed by timeout-minutes left the run grey. Only a synchronize run can
// be superseded, even when a newer commit arrives during a ready check.
for (const file of ['links.yml', 'security.yml', 'workflows.yml']) {
  const source = readFileSync(`.github/workflows/${file}`, 'utf8').replaceAll('\r\n', '\n');
  const block = getJobBlock(source, 'pipeline-status');
  assert.ok(block, `${file} has a pipeline-status gate`);
  assert.match(block, / {4}if: always\(\)/, `${file} gate runs after failures and cancellations`);
  assert.match(block, /NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/, `${file} gate receives every dependency result`);
  assert.match(block, /RUN_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/, `${file} gate compares the PR head`);
  assert.match(block, /HEAD_REF: /, `${file} gate knows which ref to compare`);
  assert.match(block, /run: bash scripts\/check-pipeline-status\.sh/, `${file} gate uses the shared script`);
  assert.match(block, /REQUIRED_SUCCESS_JOBS: .*needs\.detect-pr\.outputs\.run-checks == 'false' && 'detect-pr'/);
  const others = listWorkflowJobs(source).filter(job => job !== 'pipeline-status');
  const requiredOnPr = block.match(/REQUIRED_SUCCESS_JOBS: .*\|\| '([^']+)'/)[1].split(' ');
  assert.deepEqual(requiredOnPr.sort(), [...others].sort(), `${file} checks every selected job on a non-placeholder PR`);
  assert.deepEqual(listNeededJobs(block).sort(), others.sort(), `${file} gate observes every other job`);
}

// Issue #2198: the top-level default used to be `read-all`, which zizmor
// flags as excessive-permissions -- it also grants read access to actions,
// packages and security events. Every workflow now declares the narrowest
// default that still allows checkout, and any job needing more writes its
// own `permissions:` block.
for (const [name, source] of [
  ['release', workflow],
  ['cleanup', cleanupWorkflow],
  ['security', securityWorkflow],
]) {
  assert.doesNotMatch(source, /uses: actions\/(?:checkout|setup-node)@v5/, `${name} workflow uses Node 24-native action releases`);
  assert.match(source, /GIT_CONFIG_KEY_0:\s*init\.defaultBranch/, `${name} workflow suppresses Git's obsolete default-branch warning`);
  assert.doesNotMatch(source, /^permissions: read-all$/m, `${name} workflow does not default to blanket read-all permissions`);
  assert.match(source, /^permissions:\n {2}contents: read$/m, `${name} workflow defaults to least-privilege read permissions`);
}

assert.match(securityWorkflow, /uses: github\/codeql-action\/analyze@v4/, 'CodeQL analyzes source and workflow code');
assert.match(securityWorkflow, /uses: actions\/dependency-review-action@v5/, 'dependency changes receive a high-severity gate');
assert.match(securityWorkflow, /fail-on-severity: high/, 'high-severity dependency findings fail review');
assert.match(securityWorkflow, /schedule:\n\s+- cron:/, 'security scanning also runs on a schedule');

assert.doesNotMatch(workflow, /timeout [^\n]+\|\| (?:true|echo)/, 'CLI smoke-test failures are never swallowed');
assert.match(verifyLogScript, /https:\/\/example\.com\/not-a-github-repository/, 'log smoke test uses a deterministic non-GitHub fixture');
assert.match(verifyLogScript, /SOLVE_STATUS" -ne 1/, "log smoke test requires the fixture's exact failure status");
assert.match(verifyLogScript, /Not a GitHub URL/, 'log smoke test requires the expected terminal validation reason');
assert.doesNotMatch(verifyLogScript, /SOLVE_STATUS" -ne 124/, 'log smoke test cannot accept a timeout as success');

const runGate = (needs, isMain = false, extraEnv = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'pipeline-status-'));
  const stepOutput = join(directory, 'output');
  try {
    writeFileSync(stepOutput, '');
    const result = spawnSync('bash', ['scripts/check-pipeline-status.sh'], {
      timeout: 10_000,
      encoding: 'utf8',
      env: { ...process.env, NEEDS_JSON: JSON.stringify(needs), IS_MAIN: String(isMain), REQUIRED_SUCCESS_JOBS: '', ALLOW_COMMIT_SUPERSESSION: 'false', RUN_SHA: '', HEAD_REF: '', BRANCH_HEAD_SHA: '', GITHUB_OUTPUT: stepOutput, ...extraEnv },
    });
    return { ...result, stepOutput: readFileSync(stepOutput, 'utf8') };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

let result = runGate({ lint: { result: 'success' }, release: { result: 'skipped' } });
assert.equal(result.status, 0, result.stderr);
assert.equal(result.stepOutput, '', 'completed pipelines still run the final freshness check');

for (const needs of [{}, [], null, false, 0, '', [{ result: 'success' }], { '': { result: 'failure' } }]) {
  result = runGate(needs);
  assert.equal(result.status, 1, `invalid needs passed: ${JSON.stringify(needs)}`);
  assert.match(result.stderr, /Invalid NEEDS_JSON/);
}
const required = { REQUIRED_SUCCESS_JOBS: 'detect-pr lint' };
for (const needs of [{ 'detect-pr': { result: 'success' } }, { 'detect-pr': { result: 'success' }, lint: { result: 'skipped' } }]) {
  result = runGate(needs, false, required);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /required jobs.*lint/i);
}
result = runGate({ 'detect-pr': { result: 'success' }, lint: { result: 'success' }, deploy: { result: 'skipped' } }, false, required);
assert.equal(result.status, 0, result.stderr);

result = runGate({ lint: { result: 'failure' } });
assert.equal(result.status, 1, 'failed jobs fail the terminal gate on every ref');
assert.match(result.stdout, /Failing jobs: lint/);

result = runGate({ release: { result: 'cancelled' } }, true);
assert.equal(result.status, 1, 'timeout cancellation fails the terminal gate on main');
assert.match(result.stdout, /cancelled jobs on main: release/i);

// Issue #4029: a result the gate does not know (e.g. "abandoned", a job that
// never got a runner) fails closed instead of passing.
result = runGate({ lint: { result: 'success' }, zizmor: { result: 'abandoned' } });
assert.equal(result.status, 1, 'an unknown job result fails the terminal gate');
assert.match(result.stdout, /::error::Pipeline has jobs that neither succeeded nor were skipped: zizmor \(abandoned\)/);
result = runGate({ lint: {} });
assert.equal(result.status, 1, 'a job without a result fails the terminal gate');
assert.match(result.stdout, /lint \(no result\)/);

// Only a synchronize run may be replaced. A later commit cannot explain a
// cancellation on a ready or manual run in its own concurrency group.
const replacedHead = { RUN_SHA: 'a'.repeat(40), HEAD_REF: 'refs/pull/1/head', BRANCH_HEAD_SHA: 'b'.repeat(40) };
result = runGate({ test: { result: 'cancelled' } }, false, replacedHead);
assert.equal(result.status, 1, 'a newer commit cannot excuse a cancelled ready or manual run');
assert.match(result.stdout, /this run is in a separate concurrency group/);
assert.equal(result.stepOutput, '');

result = runGate({ test: { result: 'cancelled' }, lint: { result: 'skipped' } }, false, { ...replacedHead, ALLOW_COMMIT_SUPERSESSION: 'true', REQUIRED_SUCCESS_JOBS: 'test lint' });
assert.equal(result.status, 0, 'superseded PR cancellations remain non-fatal');
assert.match(result.stdout, /::notice::Cancelled jobs: test\. A newer commit superseded this run/);
assert.equal(result.stepOutput, 'superseded=true\n', 'the obsolete commit must not rerun the live freshness check');

result = runGate({ lint: { result: 'failure' }, test: { result: 'cancelled' } }, false, { ...replacedHead, ALLOW_COMMIT_SUPERSESSION: 'true' });
assert.equal(result.status, 1, 'a real failure still fails a superseded run');
assert.equal(result.stepOutput, '');

result = runGate({ test: { result: 'cancelled' } }, false, { ...replacedHead, ALLOW_COMMIT_SUPERSESSION: 'true', BRANCH_HEAD_SHA: 'a'.repeat(40) });
assert.equal(result.status, 1, 'a PR job cancelled by its timeout fails the gate');
assert.match(result.stdout, /::error::Pipeline has cancelled jobs: test, but no newer commit superseded this run/);
assert.equal(result.stepOutput, '');

// Issue #3785: a checkout timeout once passed as a superseded PR run.
result = runGate({ test: { result: 'cancelled' } }, false, { ALLOW_COMMIT_SUPERSESSION: 'true' });
assert.equal(result.status, 1, 'a PR job timeout must fail the terminal gate, including without a replacement run');
assert.match(result.stdout, /::error::Pipeline has cancelled jobs.*test/);
assert.match(result.stdout, /cannot tell whether a newer commit superseded this run/, 'an unknown run head fails closed');

const gateStep = workflow.slice(workflow.indexOf('  pipeline-status:'));
assert.match(gateStep, /IS_MAIN: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/, 'workflow_dispatch runs on main are held to the main policy');
assert.match(gateStep, /RUN_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/, 'the gate compares the PR head, not the merge commit');
assert.match(gateStep, /HEAD_REF: .*refs\/pull\/\{0\}\/head.*github\.ref \}\}/, 'the gate reads the PR head ref');
assert.match(gateStep, /id: pipeline_status/, 'the release workflow exposes the status step output');
const freshnessCondition = /if: github\.event_name == 'pull_request' && needs\.detect-changes\.outputs\.run-checks == 'true' && steps\.pipeline_status\.outputs\.superseded != 'true'/;
assert.match(gateStep.split('uses: actions/setup-node@v7')[1]?.split('- name:')[0] ?? '', freshnessCondition, 'superseded and placeholder-only PR runs skip Node setup for the final freshness check');
assert.match(gateStep.split('- name: Recheck dependency and model freshness after long-running builds')[1] ?? '', freshnessCondition, 'current and independently completed PR runs with changes still recheck freshness');

console.log('ci-integrity-2150.test.mjs: all assertions passed');
