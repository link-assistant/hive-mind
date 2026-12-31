#!/usr/bin/env node
/**
 * @hive-mind-test-suite github-integration
 * Exercise solve's prompt against real comments without repository-creation permissions.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { gh, ghApi } from '../src/lib/github/automation/actions.mjs';
import { disposableTarget, createBranchFixture, cleanupBranchFixture, fixtureBranch } from '../src/lib/github/automation/fixtures/task-fixture.mjs';

const execute = promisify(execFile);
export async function verifyFeedback(run, report) {
  // A rejected execFile may still include a complete prompt. Never publish
  // that prompt or the error's attached stdout/stderr in the Actions log.
  let output;
  try {
    const result = await run();
    output = result.stdout + result.stderr;
  } catch (error) {
    const exit = Number.isInteger(error.code) ? error.code : null;
    const signal = /^SIG[A-Z0-9]+$/.test(error.signal) ? error.signal : null;
    await writeFile(report, JSON.stringify({ exit, signal }));
    // eslint-disable-next-line preserve-caught-error -- execFile attaches the full prompt to its error. Preserve only the exit and signal.
    throw new Error('Feedback dry run failed (' + (signal || (exit === null ? 'unknown exit' : 'exit ' + exit)) + ')', { cause: { exit, signal } });
  }
  const start = output.indexOf('Issue to solve:');
  const count = start < 0 ? null : /New comments on the pull request: (\d+)\b/.exec(output.slice(start));
  const newComments = count ? Number(count[1]) : null;
  await writeFile(report, JSON.stringify({ exit: 0, newComments }));
  assert.equal(newComments, 2, 'Unexpected feedback count in the dry-run prompt');
}

async function integration() {
  const env = process.env;
  const create = env.AUTOMATION_CAN_CREATE_REPOSITORIES === 'true';
  const owner = env.GITHUB_REPOSITORY?.split('/')[0];
  const authorization = create && owner ? { ...env, HIVE_MIND_FIXTURE_REPOSITORY: owner + '/test-feedback-lines-' + randomUUID() } : env;
  const repository = disposableTarget(authorization);
  if (create && !owner) throw new Error('Missing repository owner');
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const reportPath = join(env.RUNNER_TEMP || (await mkdtemp(join(tmpdir(), 'feedback-evidence-'))), 'feedback-lines-cleanup.json');
  console.log('Fixture cleanup record', reportPath);
  const save = () => writeFileSync(reportPath, JSON.stringify({ repository, baseBranch, resources: fixture, incomplete: true }), { mode: 0o600 });
  const api = async (...args) => {
    stop.signal.throwIfAborted();
    return ghApi(...args);
  };

  let disposableRepository = false;
  const baseBranch = fixtureBranch({ kind: 'integration', runId: randomUUID(), tool: 'feedback', model: 'lines' });
  let fixture;
  let directory;
  let testError;
  let cleanup = { errors: [], retainedBranches: [] };
  try {
    save();
    if (create) {
      await gh(['repo', 'create', repository, '--public', '--add-readme']);
      disposableRepository = true;
    }
    fixture = await createBranchFixture({
      repository,
      env: authorization,
      api,
      baseBranch,
      readme: '# Feedback test\n',
      title: 'Test feedback lines',
      body: 'Integration fixture for issue #168.',
      onResource: partial => {
        fixture = partial;
        save();
        stop.signal.throwIfAborted();
      },
    });
    const commit = async (parent, text) => {
      const blob = await api(`repos/${repository}/git/blobs`, { method: 'POST', body: { content: text, encoding: 'utf-8' } });
      const tree = await api(`repos/${repository}/git/trees`, { method: 'POST', body: { tree: [{ path: 'README.md', mode: '100644', type: 'blob', sha: blob.sha }] } });
      return api(`repos/${repository}/git/commits`, { method: 'POST', body: { message: 'Feedback fixture update', tree: tree.sha, parents: [parent] } });
    };
    const initial = await api(`repos/${repository}/git/ref/heads/${baseBranch}`);
    const head = `${baseBranch}-head`;
    const first = await commit(initial.object.sha, '# Feedback test\nFirst update\n');
    await api(`repos/${repository}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${head}`, sha: first.sha } });
    fixture.branches.push(head);
    fixture.tips[head] = first.sha;
    save();
    const pr = await api(`repos/${repository}/pulls`, { method: 'POST', body: { title: `issue-${fixture.issueNumber}: feedback test`, body: `Fixes #${fixture.issueNumber}`, base: baseBranch, head } });
    fixture.pullRequestNumber = pr.number;
    save();
    const comment = body => api(`repos/${repository}/issues/${pr.number}/comments`, { method: 'POST', body: { body } });
    await comment('First old comment');
    await comment('Second old comment');
    // GitHub timestamps have one-second precision; separate both sides of the baseline.
    await sleep(2000);
    const baseline = await commit(first.sha, '# Feedback test\nBaseline update\n');
    await api(`repos/${repository}/git/refs/heads/${head}`, { method: 'PATCH', body: { sha: baseline.sha } });
    fixture.tips[head] = baseline.sha;
    save();
    await sleep(2000);
    await comment('Third comment, new after baseline');
    await comment('Fourth comment, new after baseline');
    directory = await mkdtemp(join(tmpdir(), 'hive-feedback-'));
    await gh(['repo', 'clone', repository, directory, '--', '--branch', head, '--single-branch', '--depth', '2']);
    await execute('git', ['-C', directory, 'config', 'user.name', 'Hive Mind integration']);
    await execute('git', ['-C', directory, 'config', 'user.email', 'hive-mind-integration@users.noreply.github.com']);
    const solve = new URL('../src/cli/solve.mjs', import.meta.url).pathname;
    const report = join(process.env.RUNNER_TEMP || tmpdir(), 'feedback-lines-integration.log');
    await verifyFeedback(() => execute(process.execPath, [solve, pr.html_url, '--base-branch', baseBranch, '--dry-run', '--verbose', '--skip-tool-connection-check'], { cwd: directory, env: process.env, maxBuffer: 64 * 1024 * 1024 }), report);
    console.log(`Feedback integration passed: ${pr.html_url}; log: ${report}`);
  } catch (error) {
    testError = error;
    console.error('Feedback integration failure before cleanup:', error);
  } finally {
    if (fixture && process.env.E2E_KEEP !== 'true') {
      cleanup = await cleanupBranchFixture(fixture);
    }
    if (disposableRepository && process.env.AUTOMATION_CAN_DELETE_REPOSITORIES === 'true' && process.env.E2E_KEEP !== 'true') {
      try {
        await gh(['repo', 'delete', repository, '--yes']);
        cleanup = { errors: [], retainedBranches: [] }; // Repository deletion removes its fixture resources.
      } catch (error) {
        cleanup.errors.push(error.message);
      }
    }
    if (directory) await rm(directory, { recursive: true, force: true });
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    await writeFile(reportPath, JSON.stringify({ repository, baseBranch, interrupted: stop.signal.aborted, resources: fixture, kept: process.env.E2E_KEEP === 'true', testError: testError?.message, ...cleanup }, null, 2));
  }
  if (testError) throw new AggregateError([testError, ...cleanup.errors.map(message => new Error(message))], 'Feedback integration failed; cleanup errors are included', { cause: testError });
  assert.deepEqual(cleanup.errors, [], 'Fixture cleanup must succeed except for explicitly reported repository deletion rules');

  stop.signal.throwIfAborted();
}
if (import.meta.main) {
  if (process.env.ENABLE_REAL_GITHUB_E2E === 'true') await integration();
  else console.log('Live GitHub fixture disabled');
}
