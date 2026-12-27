/**
 * @hive-mind-test-suite default,pr-essential
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareRecoveryWorkspace } from '../src/recovery/workspace.mjs';
import { announceKillOnPullRequest, argsIncludeAttachLogs } from '../src/lib/sessions/monitor/kill-sections.mjs';
import { resumeAfterToolKill } from '../src/lib/cli/solve/tool-kill-resume.mjs';
import { parseSessionStatusOutput } from '../src/lib/docker/isolation/parsers.mjs';
import { classifyTaskFailure } from '../src/lib/cli/tasks/failure-signature.mjs';

async function temporary(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'hm-recovery-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('recovery respects a live index writer, foreign lock types and a linked worktree index', { timeout: 10000 }, async t => {
  const dir = await temporary(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base');
  const tree = join(dir, 'linked');
  git('worktree', 'add', '--detach', '-q', tree);
  const lock = git('-C', tree, 'rev-parse', '--path-format=absolute', '--git-path', 'index') + '.lock';
  const handle = await fs.open(lock, 'wx');
  try {
    await assert.rejects(prepareRecoveryWorkspace(tree), /holds index.lock/);
    await handle.writeFile('interrupted');
    assert.equal(await fs.readFile(lock, 'utf8'), 'interrupted');
  } finally {
    await handle.close();
  }
  await prepareRecoveryWorkspace(tree);
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
  await fs.symlink(join(dir, 'not-an-index'), lock);
  await assert.rejects(prepareRecoveryWorkspace(tree), /Unexpected lock type/);
  assert.ok((await fs.lstat(lock)).isSymbolicLink());
});

test('restricted procfs requires exclusive kernel access before moving a lock', { timeout: 10000 }, async t => {
  const dir = await temporary(t);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const lock = join(dir, '.git/index.lock');
  const handle = await fs.open(lock, 'wx');
  const stat = fs.stat;
  t.mock.method(fs, 'stat', async (path, ...args) => {
    if (path.startsWith(`/proc/${process.pid}/fd/`)) throw Object.assign(new Error('restricted'), { code: 'EACCES' });
    return stat(path, ...args);
  });
  try {
    await assert.rejects(prepareRecoveryWorkspace(dir), /Another process holds index.lock/);
    await fs.access(lock);
  } finally {
    await handle.close();
  }
  await prepareRecoveryWorkspace(dir);
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
});

test('finalization skips workspace cleanup after a blocked recovery preflight', async () => {
  const { finalizeSolveProcess } = await import('../src/lib/cli/solve/finalize.mjs');
  const noop = () => {};
  let cleaned = false;
  await finalizeSolveProcess({ tempDir: null, argv: { autoCleanup: true }, log: noop, closeSentry: noop, logActiveHandles: noop, getLogFile: noop, safeExit: noop, formalAiIdleDuties: noop, cleanupTempDirectory: () => (cleaned = true) });
  assert.equal(cleaned, false);
});

test('a refused in-process recovery leaves the busy checkout untouched even with auto-cleanup', { timeout: 10000 }, async t => {
  const { cleanupTempDirectory } = await import('../src/lib/cli/solve/cleanup.mjs');
  const { collectAndCommitDevelopmentLogArtifacts } = await import('../src/lib/github/logs/development-log.mjs');
  const { commitUncommittedChangesOnCriticalError } = await import('../src/lib/git/critical-error-commit.mjs');
  const dir = await temporary(t);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const lock = join(dir, '.git/index.lock');
  const handle = await fs.open(lock, 'wx');
  const events = [];
  const argv = { autoCleanup: true };
  const unexpected = () => assert.fail('must not launch or write to the checkout');
  try {
    await handle.writeFile('busy');
    const result = await resumeAfterToolKill({ tempDir: dir, argv, env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' }, toolResult: { success: false, signal: 'SIGKILL' }, runIteration: unexpected, log: async line => events.push(line) });
    assert.equal(result.resumed, false);
    assert.match(result.toolResult.errorInfo.message, /holds index.lock/);
    await cleanupTempDirectory(dir, argv, false);
    assert.equal(await fs.readFile(lock, 'utf8'), 'busy');
    assert.equal((await commitUncommittedChangesOnCriticalError({ tempDir: dir, $: unexpected })).committed, false);
    assert.equal((await collectAndCommitDevelopmentLogArtifacts({ enabled: true, repositoryPath: dir, $: unexpected })).skipped, 'recovery-blocked');
    assert.match(
      events.find(line => line.includes('"phase":"failed"')),
      /"exitCode":null/
    );
  } finally {
    await handle.close();
  }
  await prepareRecoveryWorkspace(dir);
  await cleanupTempDirectory(dir, argv, false);
  await assert.rejects(fs.access(dir), { code: 'ENOENT' });
});

test('the incident signatures distinguish a main OOM, a generic SIGKILL and the fourth checkout failure', () => {
  const text = "2026-12-21T18:26:42.445658055Z fatal: Unable to create '/tmp/repo/.git/index.lock': File exists.";
  assert.equal(classifyTaskFailure({ exitCode: 1 }, text), 'git-index-lock');
  assert.equal(classifyTaskFailure(parseSessionStatusOutput(JSON.stringify({ exitCode: 137, options: { exitEvidence: { mainOom: true } }, cgroupMemory: { oomKills: 0 } })), 'no rollout found for thread id'), 'cgroup-oom');
  assert.notEqual(classifyTaskFailure({ exitCode: 137 }), 'cgroup-oom');
});

test('only a successful log publication from this attempt suppresses the warning log', async t => {
  const dir = await temporary(t);
  const logPath = join(dir, 'session.log');
  const log = 'x'.repeat(65495) + '\n[2026-12-21T18:26:42Z] [INFO]   ✅ Solution draft log uploaded to Pull Request as comment (id=123)\n' + 'large tail\n'.repeat(7000);
  await fs.writeFile(logPath, log + '❌ Failed to upload log to Pull Request\n');
  const uploads = [];
  const sessionInfo = { args: ['--attach-logs'], logPath, recoveryLifecycle: { commentUrl: 'posted' } };
  const announce = () => announceKillOnPullRequest({ pullRequestUrl: 'https://github.com/o/r/pull/42', sessionInfo, resumed: true, exitCode: 137, attachLog: async options => uploads.push(await fs.readFile(options.logFile, 'utf8')) });
  await announce();
  assert.equal(uploads.length, 0);
  await announceKillOnPullRequest({ pullRequestUrl: 'https://github.com/o/r/pull/42', sessionInfo, resumed: true, attemptLog: null, exitCode: 137, attachLog: async () => uploads.push('successor log') });
  sessionInfo.killRecoveryLogStartBytes = Buffer.byteLength(log);
  await announce();
  assert.deepEqual(uploads, ['❌ Failed to upload log to Pull Request\n']);
  sessionInfo.explicitResumeLogStartBytes = Buffer.byteLength(await fs.readFile(logPath));
  await fs.appendFile(logPath, 'explicitly resumed\n');
  await announce();
  assert.equal(uploads[1], 'explicitly resumed\n');
  assert.equal(argsIncludeAttachLogs(['--attach-logs', '--no-attach-logs']), false);
  assert.equal(argsIncludeAttachLogs(['--attach-logs=false']), false);
});

test('in-process SIGKILL recovery stops after five attempts, keeping one restart and one log per handoff', { timeout: 10000 }, async t => {
  const logFile = join(await temporary(t), 'session.log');
  const earlier = '✅ Solution draft log uploaded to Pull Request as comment (id=123)\n';
  await fs.writeFile(logFile, earlier + 'run0');
  const cards = new Map(),
    logs = [],
    events = [];
  let runs = 0;
  const killed = { success: false, signal: 'SIGKILL' };
  const result = await resumeAfterToolKill({
    toolResult: killed,
    argv: { attachLogs: true },
    env: { HIVE_MIND_SESSION_KILL_RESUME_DELAY: '0' },
    $: () => {},
    owner: 'o',
    repo: 'r',
    prNumber: 42,
    getLogFile: () => logFile,
    logStart: Buffer.byteLength(earlier),
    log: async line => events.push(line),
    postComment: async ({ body, commentId }) => {
      const id = commentId || cards.size + 1;
      cards.set(id, body);
      return { ok: true, commentId: id };
    },
    attachLog: async options => logs.push(await fs.readFile(options.logFile, 'utf8')),
    runIteration: async () => {
      await fs.appendFile(logFile, 'run' + ++runs);
      return killed;
    },
  });
  assert.equal(result.attemptsUsed, 5);
  assert.deepEqual(logs, ['run0', 'run1', 'run2', 'run3', 'run4']);
  assert.equal(cards.size, 5);
  assert.equal(events.filter(line => line.includes('"phase":"failed"')).length, 5);
  for (let n = 1; n <= 5; n++) assert.match(cards.get(n), /⚠️ Working session restarted.*SIGKILL/);
  assert.match(cards.get(5), /❌ Working process stopped/);
});

test('a Git writer that dies mid-index update leaves a recoverable lock', { timeout: 10000 }, async t => {
  const dir = await temporary(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base');
  const lock = join(dir, '.git/index.lock');
  // Wait on stdin while Git itself owns the lock, without consuming memory.
  const child = spawn('git', ['update-index', '--add', '--stdin'], { cwd: dir });
  const closed = once(child, 'close');
  try {
    for (let i = 0; i < 100 && !(await fs.stat(lock).catch(() => null)); i++) await delay(10);
    await fs.access(lock);
    await assert.rejects(prepareRecoveryWorkspace(dir), /Another Git process is active/);
    await fs.access(lock);
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
  await fs.access(lock);
  await prepareRecoveryWorkspace(dir);
  await assert.rejects(fs.access(lock), { code: 'ENOENT' });
  assert.equal(git('status', '--porcelain'), '');
});

test('a refused launch records the prior kill and a distinct failure with no invented process exit', async () => {
  const { startKillRecoverySession } = await import('../src/lib/sessions/kill/resume.mjs');
  const { recoveryLifecycleCallback } = await import('../src/lib/sessions/recovery-lifecycle.mjs');
  const sessionInfo = { startTime: new Date(0), killRecoveryResumed: true, killRecoveryAttempts: 1, isolationBackend: 'screen', recoveryLifecycle: { kind: 'container', phase: 'running', attempt: 1 } };
  const events = [];
  const result = await startKillRecoverySession({
    sessionInfo,
    sessionName: 'prior',
    plan: { shouldResume: true, attempt: 2, maxAttempts: 5, command: { args: [] } },
    onLifecycle: recoveryLifecycleCallback({ sessionInfo, sessionName: 'prior', previousExitCode: 137, pullRequestUrl: 'https://github.com/o/r/pull/42', options: { runCommand: async () => ({ code: 1, stderr: 'Unavailable' }) }, logEvent: (_, event) => events.push(event) }),
    runner: { generateSessionId: () => 'next', executeWithIsolation: async () => ({ success: false, error: 'Launch rejected' }) },
    resolveFreshCommand: async () => null,
    sleep: async () => {},
    trackSession: () => assert.fail('never launched'),
  });
  assert.equal(result.resumed, false);
  assert.deepEqual(
    events.filter(e => e.outerTerminal).map(e => [e.attempt, e.phase, e.exitCode]),
    [
      [1, 'superseded', 137],
      [2, 'failed', null],
    ]
  );
  assert.equal(sessionInfo.recoveryContext.restart, undefined);
  assert.equal(sessionInfo.recoveryLifecycle.outerTerminal, true);
  assert.equal(sessionInfo.recoveryLifecycle.exitCode, null);
});

test('a stop during launch preparation closes the pending attempt without a process exit', async () => {
  const { startKillRecoverySession } = await import('../src/lib/sessions/kill/resume.mjs');
  const { recoveryLifecycleCallback } = await import('../src/lib/sessions/recovery-lifecycle.mjs');
  const sessionInfo = { isolationBackend: 'screen' };
  const events = [];
  const result = await startKillRecoverySession({
    sessionInfo,
    sessionName: 'prior',
    plan: { shouldResume: true, attempt: 1, maxAttempts: 5, command: { args: [] } },
    onLifecycle: recoveryLifecycleCallback({ sessionInfo, sessionName: 'prior', previousExitCode: 137, logEvent: (_, event) => events.push(event) }),
    runner: { generateSessionId: () => 'next', executeWithIsolation: async () => assert.fail('never launched') },
    resolveFreshCommand: async () => {
      sessionInfo.stopRequestedByUser = true;
      return null;
    },
    sleep: async () => {},
    trackSession: () => assert.fail('never tracked'),
  });
  assert.equal(result.reason, 'stopped-by-user');
  assert.deepEqual(
    events.filter(e => e.outerTerminal).map(e => [e.attempt, e.phase, e.exitCode]),
    [[1, 'stopped', null]]
  );
});
