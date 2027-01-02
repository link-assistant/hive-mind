// @hive-mind-test-suite default,pr-essential
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { reportRecoveryLifecycle } from '../src/lib/sessions/recovery-lifecycle.mjs';
import { sessionEvidence } from '../src/hive-manager/task/lib/session-evidence.mjs';
import { currentProgress } from '../src/lib/sessions/current-progress.mjs';
import { startKillRecoverySession } from '../src/lib/sessions/kill/resume.mjs';
import { withWorkerCheckpoint, createWorkerCheckpoint } from '../src/lib/cli/tasks/worker-checkpoint.mjs';
import { openWorkerGit } from '../src/lib/github/task/worker-git.mjs';
import { latestWorker } from '../src/lib/sessions/worker-progress.mjs';
import { restartBody } from '../src/lib/sessions/memory-report.mjs';
import { prepareRecoveryWorkspace } from '../src/recovery/workspace.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';
const at = time => '2026-12-28T' + time + '.000Z';
const sample = { id: 'aaaaaaaa-1111-4222-8333-444444444444', at: at('17:11:42'), local: '112abc507'.padEnd(40, '1'), pushed: '49c240ed2'.padEnd(40, '2'), localCount: 77, pushedCount: 75, ahead: 2, pinned: true, ci: 'running', run: 52315489031, activity: at('16:22:21'), wake: at('17:17:21'), wait: 'ci' };
const marker = data => '[HIVE-MIND WORKER] ' + JSON.stringify(data) + '\n';
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'worker-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test('Translator 91 replay separates the recovery number, attempt, session and execution, and ignores monitor writes', async t => {
  const dir = await fixture(t);
  const logPath = join(dir, 'task.log');
  await writeFile(logPath, marker(sample));
  let now = Date.parse(at('17:12:05'));
  const sessionInfo = { logPath, killRecoveryResumed: true, killRecoveryAttempts: 2, killRecoveryLogStartBytes: 0, startTime: at('06:57:43'), sessionId: '27d5a167-c9b4-4ab1-8b8e-d25d9c916d79', executionUuid: '53946b31-9081-458f-a29e-219f72bc7f7e' };
  const report = () => reportRecoveryLifecycle({ sessionName: sessionInfo.sessionId, sessionInfo, options: { recoveryNow: () => now } });
  const card = await report();
  assert.match(card, /Attempt 3 · recovery 2/);
  for (const text of [sample.id, sessionInfo.sessionId, sessionInfo.executionUuid, '112abc507', '49c240ed2', '75 pushed', '2 unpushed', 'CI run 52315489031', '17:17:21', 'Waiting for CI']) assert.ok(card.includes(text), text);
  assert.equal(currentProgress(sessionInfo).waiting, true);
  assert.equal(sessionEvidence(sessionInfo).worker.ahead, 2);
  assert.equal(await report(), null);
  now = Date.parse(at('17:13:01'));
  await appendFile(logPath, marker({ ...sample, at: at('17:13:00'), ci: 'success' }));
  assert.match(await report(), /CI finished before wake/);
  now = Date.parse(at('17:17:24'));
  assert.match(await report(), /overdue/);
  assert.equal(sessionInfo.recoveryLifecycle.lastOutputAt, undefined);
  await appendFile(logPath, marker({ ...sample, at: at('17:17:29'), activity: at('17:17:29'), ci: 'success', wake: null, wait: null }));
  now = Date.parse(at('17:17:30'));
  assert.doesNotMatch(await report(), /overdue|Waiting for CI/);
  now += 11 * 60000;
  assert.match(await report(), /possibly stalled/);
  assert.equal(sessionInfo.recoveryLifecycle.lastOutputAt, undefined);
});

test('typed wait and early CI completion are independent of the sampling timer', async () => {
  let now = Date.parse(at('16:22:21'));
  const events = [];
  let ci = 'running';
  const observer = createWorkerCheckpoint(
    async run => ({ run, ci, local: sample.local, pushed: sample.pushed }),
    entry => events.push(entry),
    () => now
  );
  observer.observe({ type: 'item.completed', item: { type: 'command_execution', command: "/bin/bash -lc 'gh run view 52315489031 --repo link-foundation/universal-translator'" } }, true);
  await observer.sample();
  const request = { type: 'mcp_tool_call', tool: 'sleep', server: 'clock', arguments: { duration_ms: 3300000 } };
  observer.observe({ type: 'item.started', item: request }, false);
  assert.equal(events.at(-1).wait, 'ci');
  assert.equal(events.at(-1).wake, sample.wake);
  ci = 'success';
  now += 600000;
  await observer.sample();
  const current = events.at(-1);
  assert.equal(current.run, sample.run);
  assert.equal(current.activity, sample.activity);
  assert.match(restartBody({ number: 2, worker: current, workerUpdated: current.at }), /CI finished before wake/);
  observer.observe({ type: 'item.completed', item: request }, true);
  assert.equal(events.at(-1).wake, undefined);
  observer.observe({ type: 'item.completed', item: { type: 'agent_message', text: 'gh run view 123' } }, true);
  observer.observe({ type: 'item.started', item: { type: 'command_execution', command: 'sleep 60' } }, false);
  assert.equal(events.at(-1).wait, 'sleep');
  await observer.stop();
});

test('head counts use a real attempt baseline, validated PR and exact CI revision', async t => {
  const tempDir = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: tempDir, encoding: 'utf8' }).trim();
  const commit = message => {
    git('-c', 'user.name=Example', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'topic');
  git('remote', 'add', 'origin', 'https://github.com/example/project.git');
  commit('earlier attempts');
  const params = { tempDir, branchName: 'topic', owner: 'example', repo: 'project', prNumber: 91 };
  let pushed,
    ciHead,
    ref = 'topic';
  const read = async path => (path === 'pulls/91' ? { number: 91, head: { ref, repo: { full_name: 'example/project' }, sha: pushed } } : { id: sample.run, head_sha: ciHead, status: 'completed', conclusion: 'success' });
  const probe = await openWorkerGit(params, undefined, read);
  const { createRetryProgressObserver } = await import('../src/lib/agents/tools/runtime/retry-progress.mjs');
  const { parseCodexExecJsonOutput } = await import('../src/lib/agents/tools/codex.mjs');
  const lines = [];
  await withWorkerCheckpoint(
    { ...params, log: line => lines.push(line) },
    async () => {
      const { observe } = createRetryProgressObserver({ tool: 'codex', budget: { recordProgress: () => false } });
      const send = (type, command) => parseCodexExecJsonOutput(JSON.stringify({ type, item: { type: 'command_execution', command, status: 'completed', exit_code: 0 } }), {}, null, { onEvent: observe });
      send('item.completed', 'gh run view 52315489031 --json status,conclusion');
      send('item.started', 'sleep 3300');
    },
    read
  );
  assert.equal(latestWorker(lines.join('\n'), {}, Date.now()).wait, 'ci');
  pushed = commit('published');
  commit('local one');
  const local = commit('local two');
  ciHead = local;
  const evidence = await probe(sample.run);
  assert.equal(evidence.ci, undefined);
  assert.deepEqual([evidence.local, evidence.pushed, evidence.localCount, evidence.pushedCount, evidence.ahead, evidence.pinned], [local, pushed, 3, 1, 2, true]);
  ciHead = pushed;
  assert.equal((await probe(sample.run)).ci, 'success');
  const run = await read('actions/runs/' + sample.run);
  let runs = [run, run];
  const aggregate = await openWorkerGit(params, undefined, path => (path.startsWith('pulls/') ? read(path) : { total_count: runs.length, workflow_runs: runs }));
  assert.equal((await aggregate()).ci, undefined);
  runs = [{ ...run, id: undefined }];
  assert.equal((await aggregate()).ci, undefined);
  runs = [run, { ...run, id: run.id + 1 }];
  assert.equal((await aggregate()).ci, 'success');
  ref = 'other';
  assert.equal((await probe(sample.run)).pushed, undefined);
  const unavailable = await openWorkerGit(params, undefined, async () => {
    throw new Error('offline');
  });
  assert.equal((await unavailable()).ahead, undefined);
  const last = commit('between samples');
  await prepareRecoveryWorkspace(tempDir);
  git('reset', '--soft', pushed);
  for (const sha of [local, last]) assert.equal(git('rev-parse', 'refs/hive-mind/retained/' + sha), sha);
});

test('fresh recovery cannot silently orphan local commits', async () => {
  const sessionInfo = { worker: sample, isolationBackend: 'docker' };
  const events = [];
  const unexpected = () => assert.fail('fresh clone would omit local work');
  const outcome = await startKillRecoverySession({ sessionInfo, sessionName: 'worker', plan: { shouldResume: true, command: { args: [] }, attempt: 3 }, runner: { generateSessionId: unexpected, executeWithIsolation: unexpected }, trackSession: unexpected, skipInPlace: 'workspace unavailable', sleep: async () => {}, onLifecycle: event => events.push(event) });
  assert.equal(outcome.reason, 'unpushed-workspace-required');
  assert.match(events.at(-1).reason, /original workspace/);
});

test('manager excludes quoted, future, malformed and prior-attempt samples and arbitrary metadata', () => {
  const now = Date.parse(at('17:12:05'));
  const attempt = { startTime: at('17:00:00') };
  const invalid = 'quoted ' + marker(sample) + marker({ ...sample, at: at('17:13:00') }) + marker({ ...sample, id: 'secret' }) + marker({ ...sample, at: at('16:59:59') });
  assert.equal(latestWorker(invalid, attempt, now), null);
  const text = marker({ ...sample, at: '2025-01-01T00:00:00.000Z', secret: 'private', ci: 'private', wait: 'private' });
  const report = summarizeTaskEvidence({ text, available: true }, {});
  assert.equal(report.worker.pushed, sample.pushed);
  assert.doesNotMatch(JSON.stringify(report.worker), /private/);
});

import { GitHostingProvider } from '../src/lib/git-hosting/provider.mjs';
import { statuses } from '../src/lib/git-hosting/checks.mjs';
for (const name of ['gitlab', 'bitbucket'])
  test(name + ' observer preserves local evidence and checks the exact fork pipeline', async t => {
    const tempDir = await fixture(t);
    const git = (...args) => execFileSync('git', args, { cwd: tempDir, encoding: 'utf8' }).trim();
    const commit = () => git('-c', 'user.name=Example', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', 'change');
    git('init', '-q', '-b', 'topic');
    commit();
    const pushed = git('rev-parse', 'HEAD');
    const gl = name === 'gitlab';
    const owner = gl ? 'team/subgroup' : 'team';
    const api = new GitHostingProvider(name);
    const target = { owner, repo: 'project', number: 7, type: 'pull' };
    const params = { tempDir, branchName: 'topic', owner, repo: 'project', prNumber: 7, prUrl: api.buildUrl(target), hostingProvider: api };
    const offline = await openWorkerGit(params);
    const fork = gl ? 'fork/sub/project' : 'fork/project';
    git('remote', 'add', 'origin', 'git@' + api.client.host.hostname + ':' + fork + '.git');
    const probe = await openWorkerGit(params);
    commit();
    assert.equal((await offline()).localCount, 1);
    let sha = pushed;
    const paths = [];
    api.client.request = async path => {
      paths.push(path);
      if (path === api.route(target)) return gl ? { iid: 7, source_branch: 'topic', sha: pushed, source_project_id: 5, target_project_id: 2 } : { id: 7, source: { branch: { name: 'topic' }, commit: { hash: pushed }, repository: { full_name: fork } } };
      if (path === 'projects/5') return { id: 5, path_with_namespace: fork };
      if (!path.includes('/pipelines?')) throw new Error('unexpected path');
      return gl ? [{ id: 4, ref: 'topic', sha, status: 'canceled' }] : { values: [{ uuid: '{aaaaaaaa-bbbb-4444-8888-cccccccccccc}', target: { commit: { hash: sha }, ref_name: 'topic' }, state: { result: { name: 'STOPPED' } } }] };
    };
    const result = await probe();
    assert.equal(result.pushed, pushed);
    assert.equal(result.ahead, 1);
    assert.equal(result.pinned, true);
    assert.equal(result.ci, 'cancelled');
    assert.ok(paths.at(-1).includes(api.path({ owner: fork.slice(0, -8), repo: 'project' })));
    sha = 'b'.repeat(40);
    assert.equal((await probe()).ci, undefined);
  });

test('native commit statuses distinguish skipped, cancelled and unknown and validate commit identity', async () => {
  const api = new GitHostingProvider('gitlab');
  const sha = 'a'.repeat(40);
  const target = { owner: 'a', repo: 'b' };
  for (const [status, state] of [
    ['skipped', 'skipped'],
    ['canceled', 'cancelled'],
    [undefined, 'unknown'],
  ]) {
    api.client.list = async () => [{ name: 'lint', id: 1, status, sha }];
    assert.equal((await statuses(api, target, sha))[0].state, state);
  }
  api.client.list = async () => [{ name: 'lint', id: 1, status: 'success', sha: 'b'.repeat(40) }];
  await assert.rejects(statuses(api, target, sha), /identity/);
});

test('a worker ignores inherited repository overrides and never pins a different checkout', async t => {
  const tempDir = await fixture(t);
  const other = await fixture(t);
  const init = dir => {
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'topic');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', dir === tempDir ? 'task' : 'other');
    return git('rev-parse', 'HEAD');
  };
  const expected = init(tempDir);
  init(other);
  const original = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = join(other, '.git');
    const probe = await openWorkerGit({ tempDir, branchName: 'topic' });
    assert.equal((await probe()).local, expected);
  } finally {
    if (original === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = original;
  }
});

test('a partial provider response or a changed checkout cannot produce a green worker checkpoint', async t => {
  const tempDir = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: tempDir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'topic');
  git('remote', 'add', 'origin', 'https://github.com/example/project.git');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', 'sample');
  const sha = git('rev-parse', 'HEAD');
  const pull = { number: 7, head: { ref: 'topic', repo: { full_name: 'example/project' }, sha } };
  const run = { id: 5, head_sha: sha, status: 'completed', conclusion: 'success' };
  const page = { total_count: 1, workflow_runs: [run] };
  const params = { tempDir, branchName: 'topic', owner: 'example', repo: 'project', prNumber: 7 };
  for (const [pr, ci, id] of [
    [{ ...pull, error: 'unavailable' }, page],
    [pull, { ...page, truncated: true }],
    [pull, { ...page, errors: [{}] }],
    [pull, { ...run, errors: [{}] }, 5],
    [pull, { ...run, conclusion: 'invented' }, 5],
  ]) {
    const probe = await openWorkerGit(params, undefined, async path => (path.startsWith('pulls/') ? pr : ci));
    assert.equal((await probe(id)).ci, undefined);
  }
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', 'new');
  const local = git('rev-parse', 'HEAD');
  const reference = 'refs/hive-mind/retained/' + local;
  git('branch', 'keep', sha);
  git('symbolic-ref', reference, 'refs/heads/keep');
  const blocked = await openWorkerGit(params, undefined, async path => (path.startsWith('pulls/') ? pull : page));
  const evidence = await blocked();
  assert.equal(evidence.pinned, false);
  assert.equal(evidence.ci, 'success');
  assert.equal(git('rev-parse', 'keep'), sha);
  assert.equal(git('symbolic-ref', reference), 'refs/heads/keep');
  const probe = await openWorkerGit(params, undefined, async path => {
    if (path.startsWith('pulls/')) return pull;
    git('switch', '-q', '-c', 'other');
    return page;
  });
  assert.deepEqual(await probe(), {});
});

test('a failed worker log sink still emits bounded evidence and cannot end a running task', async () => {
  const lines = [];
  const prior = console.warn;
  try {
    console.warn = line => lines.push(line);
    await withWorkerCheckpoint(
      {
        log: async () => {
          throw new Error('private-canary');
        },
      },
      async () => {
        const { observeWorker } = await import('../src/lib/cli/tasks/worker-checkpoint.mjs');
        observeWorker({ type: 'item.started', item: { type: 'command_execution', command: 'sleep 1' } }, false);
      }
    );
  } finally {
    console.warn = prior;
  }
  assert.match(lines.join(' '), /worker.*checkpoint/i);
  assert.doesNotMatch(lines.join(' '), /private-canary/);
});

test('Translator 104 distinguishes an accepted launch and saved edits from new agent activity on the original card', { timeout: 15000 }, async t => {
  const dir = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trimEnd();
  git('init', '-q', '-b', 'topic');
  for (const file of ['one', 'two', 'three']) await writeFile(join(dir, file), 'original');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '-m', 'baseline');
  await writeFile(join(dir, 'one'), 'staged');
  git('add', 'one');
  for (const file of ['one', 'two', 'three', 'untracked']) await writeFile(join(dir, file), 'edited ' + file);
  const before = git('status', '--porcelain');
  const ref = await prepareRecoveryWorkspace(dir);
  assert.equal(git('status', '--porcelain'), before);
  const { checkUncommittedChanges } = await import('../src/lib/github/solve/preparation.mjs');
  const messages = [];
  const options = { tempDir: dir, argv: {}, log: async line => messages.push(line), $: () => async () => ({ code: 0, stdout: git('status', '--porcelain') }), afterCloneStatus: before };
  const feedback = await checkUncommittedChanges({ ...options, needsClone: false });
  assert.match(messages.join(' '), /reused workspace/);
  assert.doesNotMatch(messages.join(' '), /right after the clone/);
  for (const file of ['one', 'two', 'three', 'untracked']) assert.ok(feedback.some(line => line.endsWith(' ' + file)));
  assert.deepEqual(await checkUncommittedChanges({ ...options, needsClone: true }), []);
  assert.equal(git('show', ref + '^2:one'), 'staged');
  for (const file of ['one', 'two', 'three', 'untracked']) assert.equal(git('show', ref + ':' + file), 'edited ' + file);
  const logPath = join(dir, 'task.log');
  const startTime = new Date(Date.now() - 5000).toISOString();
  const sessionInfo = { startTime, logPath, sessionId: 'translator', killRecoveryResumed: true, killRecoveryStartedAt: startTime, observedContainerId: 'd'.repeat(64), chatId: 11, messageId: 17, messageThreadId: 8, recoveryLifecycle: { kind: 'container', attempt: 1, startedAt: startTime, manager: true } };
  const records = [],
    cards = [];
  const worker = createWorkerCheckpoint(
    async () => ({ local: git('rev-parse', 'HEAD') }),
    record => records.push(record)
  );
  const { withEditReceipt } = await import('./helpers/telegram-receipt.mjs');
  const bot = {
    telegram: {
      editMessageText: withEditReceipt((chat, id, _, text) => {
        cards.push([chat, id, text.includes('worker activity confirmed')]);
        return { message_thread_id: 8 };
      }),
    },
  };
  const report = async () => {
    await appendFile(logPath, records.splice(0).map(marker).join(''));
    return reportRecoveryLifecycle({ sessionName: 'translator', sessionInfo, bot });
  };
  await worker.sample();
  await report();
  assert.equal(currentProgress(sessionInfo).phase, 'recovering');
  worker.observe({ type: 'thread.started' }, false);
  await worker.sample();
  await report();
  assert.equal(currentProgress(sessionInfo).phase, 'recovering');
  worker.observe({ type: 'item.started', item: { type: 'command_execution', command: 'git status' } }, false);
  await report();
  assert.equal(currentProgress(sessionInfo).phase, 'running');
  assert.deepEqual(cards, [
    [11, 17, false],
    [11, 17, true],
  ]);
  await worker.stop();
});
