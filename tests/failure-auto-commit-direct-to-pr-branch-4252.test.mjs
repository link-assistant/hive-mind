#!/usr/bin/env node

/**
 * Regression test for issue #4252: on failures (security flags, OOM/SIGKILL,
 * budget exhaustion, no-progress stops, ...) uncommitted work was pushed to a
 * separate `recovery/<branch>` branch. Nobody continued from it: a recovery run
 * on the issue URL skipped the young pull request and opened a duplicate one
 * (TopHunter-AI/thai #1137 -> #1138), and a `recovery/issue-4248-…` branch
 * became its own pull request (#4251).
 *
 * Now the (still filtered) work is committed directly to the pull request
 * branch and pushed without force; `recovery/<branch>` is only used when that
 * is impossible or when explicitly requested. Kill recovery resumes the pull
 * request the run already opened instead of the issue.
 *
 * @hive-mind-test-suite default
 *
 * @see https://github.com/link-assistant/hive-mind/issues/4252
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, truncate, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import { $ } from 'command-stream';

import { stageAgentChanges, ensureAiToolScratchIgnored, filterAiToolScratchFromStatus } from '../src/lib/agents/ai-tool-scratch.mjs';
import { classifyUntrackedFiles, commitUncommittedChangesOnCriticalError, describePreservedWork, preservationNote, RECOVERY_BRANCH_ENV, recoveryBranchRequested } from '../src/lib/git/critical-error-commit.mjs';
import { buildResumeCommand, planKilledSessionResume, resumablePullRequestUrl } from '../src/lib/sessions/resume.mjs';
import { formatSubscriptionErrorReport } from '../src/lib/limits/subscription-error.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const source = name => readFile(join(__dirname, '..', 'src', name), 'utf8');
const quiet$ = options => $({ ...options, mirror: false });
const silentLog = async () => {};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const roots = [];
after(async () => Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))));

const BRANCH = 'issue-1135-63db05df0363';

/** A pushed PR branch holding only the `.gitkeep` placeholder, like TopHunter-AI/thai#1137. */
const prBranch = async () => {
  const root = await mkdtemp(join(tmpdir(), 'hive-4252-'));
  roots.push(root);
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  await mkdir(work);
  git(work, 'init', '-q', '-b', BRANCH);
  git(work, 'config', 'user.name', 'Hive Mind Test');
  git(work, 'config', 'user.email', 'hive-mind-test@example.invalid');
  await writeFile(join(work, 'README.md'), 'base\n');
  await writeFile(join(work, '.gitkeep'), '');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'Initial commit with task details');
  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', '-q', '-u', 'origin', BRANCH);
  return { root, remote, work, head: git(work, 'rev-parse', 'HEAD') };
};

/** What the agent left when it was SIGKILLed: real work, a build artifact and a binary. */
const leaveWork = async work => {
  await writeFile(join(work, 'README.md'), 'base\nimproved\n');
  await mkdir(join(work, 'src'), { recursive: true });
  await writeFile(join(work, 'src', 'feature.ts'), 'export const feature = true;\n');
  await mkdir(join(work, 'dist'), { recursive: true });
  await writeFile(join(work, 'dist', 'feature.js'), 'exports.feature = true;\n');
  await writeFile(join(work, 'app.bin'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
};

const preserve = (work, extra = {}) => commitUncommittedChangesOnCriticalError({ tempDir: work, branchName: BRANCH, $: quiet$, log: silentLog, reason: 'claude exited with code 137 (SIGKILL)', ...extra });

const remoteBranches = remote => git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean).sort();

test('by default the work is committed and pushed to the PR branch, filtered, without force', async () => {
  const saved = process.env[RECOVERY_BRANCH_ENV];
  delete process.env[RECOVERY_BRANCH_ENV];
  try {
    const { remote, work, head } = await prBranch();
    await leaveWork(work);
    const preserved = await preserve(work);
    assert.equal(preserved.committed, true);
    assert.equal(preserved.pushed, true);
    assert.equal(preserved.target, 'pull-request-branch');
    assert.equal(preserved.branch, BRANCH);
    assert.deepEqual(preserved.preserved.sort(), ['README.md', 'app.bin', 'src/feature.ts']);
    assert.deepEqual(preserved.skipped.sort(), ['dist/feature.js']);
    assert.deepEqual(remoteBranches(remote), [BRANCH], 'no recovery/<branch> is created');
    assert.equal(git(remote, 'rev-parse', BRANCH), preserved.commit);
    assert.equal(git(remote, 'rev-parse', `${BRANCH}^`), head, 'a fast-forward on top of the PR head');
    assert.equal(git(work, 'rev-parse', 'HEAD'), preserved.commit, 'the local branch follows, so later pushes stay fast-forwards');
    assert.equal(git(work, 'status', '--porcelain', '--untracked-files=all'), '?? dist/feature.js', 'only the skipped files remain uncommitted');
    assert.match(git(work, 'log', '-1', '--format=%B'), /Reason: claude exited with code 137 \(SIGKILL\)/);
    assert.match(describePreservedWork(preserved), /committed and pushed to this pull request's branch/);
  } finally {
    if (saved === undefined) delete process.env[RECOVERY_BRANCH_ENV];
    else process.env[RECOVERY_BRANCH_ENV] = saved;
  }
});

test('a file the agent only staged (never committed) is preserved too', async () => {
  const { remote, work } = await prBranch();
  await writeFile(join(work, 'staged.md'), 'staged only\n');
  git(work, 'add', 'staged.md');
  const preserved = await preserve(work, { useRecoveryBranch: false });
  assert.equal(preserved.target, 'pull-request-branch');
  assert.deepEqual(preserved.preserved, ['staged.md']);
  assert.match(git(remote, 'show', `${BRANCH}:staged.md`), /staged only/);
});

test('HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH=true opts into recovery/<branch>', async () => {
  assert.equal(recoveryBranchRequested({}), false, 'off by default');
  assert.equal(recoveryBranchRequested({ [RECOVERY_BRANCH_ENV]: 'true' }), true);
  assert.equal(recoveryBranchRequested({ [RECOVERY_BRANCH_ENV]: 'false' }), false);
  const saved = process.env[RECOVERY_BRANCH_ENV];
  process.env[RECOVERY_BRANCH_ENV] = 'true';
  try {
    const { remote, work, head } = await prBranch();
    await leaveWork(work);
    const preserved = await preserve(work);
    assert.equal(preserved.target, 'recovery-branch');
    assert.equal(preserved.fallbackReason, 'requested');
    assert.deepEqual(remoteBranches(remote), [BRANCH, `recovery/${BRANCH}`]);
    assert.equal(git(remote, 'rev-parse', BRANCH), head, 'the PR branch is not changed');
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
  } finally {
    if (saved === undefined) delete process.env[RECOVERY_BRANCH_ENV];
    else process.env[RECOVERY_BRANCH_ENV] = saved;
  }
});

test('detached HEAD falls back to recovery/<branch>', async () => {
  const { remote, work, head } = await prBranch();
  git(work, 'checkout', '-q', '--detach');
  await leaveWork(work);
  const preserved = await preserve(work, { useRecoveryBranch: false });
  assert.equal(preserved.target, 'recovery-branch');
  assert.equal(preserved.fallbackReason, 'HEAD is detached');
  assert.equal(git(remote, 'rev-parse', BRANCH), head);
  assert.equal(git(remote, 'rev-parse', `recovery/${BRANCH}`), preserved.commit);
  assert.match(describePreservedWork(preserved), /could not be committed to the pull request branch \(HEAD is detached\)/);
});

test('a failed recovery ref does not report that work was preserved locally', async () => {
  const { work, head } = await prBranch();
  git(work, 'branch', 'recovery');
  await leaveWork(work);
  const messages = [];
  const result = await preserve(work, { useRecoveryBranch: true, push: false, log: async message => messages.push(message) });
  assert.equal(result.committed, false);
  assert.equal(git(work, 'rev-parse', 'HEAD'), head);
  assert.match(messages.join('\n'), /Could not record local recovery branch/);
  assert.doesNotMatch(messages.join('\n'), /Uncommitted changes preserved/);
});

test('a merge in progress falls back to recovery/<branch> instead of committing a one-parent merge', async () => {
  const { remote, work, head } = await prBranch();
  git(work, 'checkout', '-q', '-b', 'other');
  await writeFile(join(work, 'README.md'), 'other side\n');
  git(work, 'commit', '-qam', 'other');
  git(work, 'checkout', '-q', BRANCH);
  await writeFile(join(work, 'README.md'), 'this side\n');
  git(work, 'commit', '-qam', 'this');
  assert.throws(() => git(work, 'merge', 'other'), 'the fixture produces a conflict');
  const localHead = git(work, 'rev-parse', 'HEAD');
  const preserved = await preserve(work, { useRecoveryBranch: false });
  assert.equal(preserved.target, 'recovery-branch');
  assert.match(preserved.fallbackReason, /MERGE_HEAD/);
  assert.equal(git(work, 'rev-parse', 'HEAD'), localHead, 'the merge is left for the next session');
  assert.equal(git(remote, 'rev-parse', BRANCH), head);
});

test('a rejected push (branch protection) undoes the local commit and falls back', async () => {
  const { remote, work, head } = await prBranch();
  await writeFile(join(remote, 'hooks', 'pre-receive'), `#!/bin/sh\nwhile read old new ref; do\n  [ "$ref" = "refs/heads/${BRANCH}" ] && { echo "GH006: Protected branch update failed" >&2; exit 1; }\ndone\nexit 0\n`, { mode: 0o755 });
  await leaveWork(work);
  const preserved = await preserve(work, { useRecoveryBranch: false });
  assert.equal(preserved.target, 'recovery-branch');
  assert.equal(preserved.pushed, true, 'the recovery branch itself is accepted');
  assert.match(preserved.fallbackReason, /GH006: Protected branch update failed/);
  assert.doesNotMatch(preserved.fallbackReason, /remote\.git/, 'remote URLs (which may carry tokens) never reach a comment');
  assert.equal(git(work, 'rev-parse', 'HEAD'), head, 'the local PR branch is rolled back to match the remote');
  assert.equal(git(remote, 'rev-parse', BRANCH), head);
  assert.equal(git(remote, 'rev-parse', `recovery/${BRANCH}`), preserved.commit);
  assert.match(git(work, 'status', '--porcelain'), /M README\.md/, 'the work is still on disk, uncommitted');
});

test('kill recovery resumes the pull request the run already opened, not the issue', () => {
  const sessionInfo = {
    command: 'solve',
    url: 'https://github.com/TopHunter-AI/thai/issues/1135',
    args: ['https://github.com/TopHunter-AI/thai/issues/1135', '--tool', 'claude', '--resume', 'old-session'],
    resolvedPullRequestUrl: 'https://github.com/TopHunter-AI/thai/pull/1137',
  };
  const command = buildResumeCommand({ sessionInfo, lastSessionId: 'aee647cd' });
  assert.deepEqual(command.args, ['https://github.com/TopHunter-AI/thai/pull/1137', '--tool', 'claude', '--resume', 'aee647cd']);
  const plan = planKilledSessionResume({ sessionInfo, lastSessionId: 'aee647cd' });
  assert.equal(plan.command.args[0], 'https://github.com/TopHunter-AI/thai/pull/1137');

  // Unrelated or missing pull requests leave the original target alone.
  assert.equal(resumablePullRequestUrl('https://github.com/a/b/issues/1', 'https://github.com/c/d/pull/2'), null, 'another repository');
  assert.equal(resumablePullRequestUrl('https://github.com/a/b/pull/1', 'https://github.com/a/b/pull/2'), null, 'already a pull request');
  assert.equal(resumablePullRequestUrl('https://github.com/a/b/issues/1', null), null);
  assert.equal(resumablePullRequestUrl('https://github.com/A/B/issues/1', 'https://github.com/a/b/pull/2'), 'https://github.com/a/b/pull/2', 'owner/repo compare case-insensitively');
  const withoutPr = buildResumeCommand({ sessionInfo: { ...sessionInfo, resolvedPullRequestUrl: undefined }, lastSessionId: 'aee647cd' });
  assert.equal(withoutPr.args[0], 'https://github.com/TopHunter-AI/thai/issues/1135');
});

test('the subscription-block report says where the work went', () => {
  const info = { label: 'Access revoked', message: 'x', reason: 'y', guidance: [] };
  const direct = formatSubscriptionErrorReport(info, { branchName: BRANCH, committed: true, preservedTarget: 'pull-request-branch' }).join('\n');
  assert.match(direct, new RegExp(`💾 Uncommitted changes were auto-committed to the PR branch ${BRANCH}`));
  const fallback = formatSubscriptionErrorReport(info, { branchName: BRANCH, committed: true, preservedTarget: 'recovery-branch' }).join('\n');
  assert.match(fallback, new RegExp(`💾 Uncommitted changes were auto-committed to the recovery/${BRANCH} branch`));
  const unavailable = formatSubscriptionErrorReport(info, { branchName: BRANCH, committed: false }).join('\n');
  assert.match(unavailable, /No recovery commit was recorded/);
  assert.doesNotMatch(unavailable, /working tree was clean/);
});

test('every failure path uses the shared filtered helper; the opt-in is wired and off by default', async () => {
  const solve = await source('cli/solve.mjs');
  assert.match(solve, /if \(argv\.autoCommitToRecoveryBranch\) process\.env\.HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH = 'true'/);
  assert.match(solve, /shouldAutoCommit && !argv\['auto-commit-uncommitted-changes'\][\s\S]{0,600}commitUncommittedChangesOnCriticalError\(\{ tempDir, branchName, \$, log, reason: limitReached \? 'usage limit reached'/, 'limit-reached and failed sessions no longer run the unfiltered `git add -A`');
  const options = await source('lib/cli/solve/config.mjs');
  assert.match(options, /'auto-commit-to-recovery-branch': \{\s*type: 'boolean',[^}]*default: false,/);
  const config = await source('lib/config/config.mjs');
  assert.match(config, /useRecoveryBranch: getenv\('HIVE_MIND_AUTO_COMMIT_TO_RECOVERY_BRANCH', 'false'\)/);
  for (const file of ['lib/automation/auto-restart-exhaustion.mjs', 'lib/sessions/progress.mjs', 'lib/github/solve/error-handlers.mjs', 'lib/agents/claude/runtime/thinking-block-recovery.mjs']) {
    assert.match(await source(file), /commitUncommittedChangesOnCriticalError\(/, `${file} preserves work through the shared helper`);
  }
});

// #4372: the task container held five commits, but git status was clean.
const commitWork = (work, count = 1) =>
  Array.from({ length: count }, (_, i) => {
    git(work, 'commit', '-qm', `Local work ${i}`, '--allow-empty');
    return git(work, 'rev-parse', 'HEAD');
  });

test('clean working tree with five unpushed commits publishes the exact HEAD and reports every SHA', async () => {
  const { work, remote } = await prBranch();
  const commits = commitWork(work, 5);
  // A stale local tracking ref claims all five were already published.
  git(work, 'update-ref', `refs/remotes/origin/${BRANCH}`, 'HEAD');
  const messages = [];
  const result = await preserve(work, { log: async message => messages.push(message) });
  assert.equal(git(remote, 'rev-parse', BRANCH), commits.at(-1));
  assert.equal(git(work, 'rev-parse', 'HEAD'), commits.at(-1));
  assert.equal(result.committed, false, 'no synthetic snapshot');
  assert.equal(result.pushed, true);
  assert.deepEqual(result.unpushedCommits, commits);
  assert.match(messages.join('\n'), /working tree clean.*5 unpushed commits/i);
  assert.doesNotMatch(messages.join('\n'), /No uncommitted changes to preserve/);
  const note = describePreservedWork(result);
  assert.match(note, /pushed to .*issue-1135/i);
  for (const sha of commits) assert.ok(note.includes(sha) && messages.join('\n').includes(sha));
  assert.doesNotMatch(note, /uncommitted changes|git revert/i);
  assert.equal((await preserve(work)).pushed, false, 'a repeated check does nothing');
});

test('retry a transient TLS push failure even with only filtered files left', async () => {
  const { remote, work } = await prBranch();
  const [head] = commitWork(work);
  await mkdir(join(work, 'dist'));
  await writeFile(join(work, 'dist/output.bin'), Buffer.from([0]));
  let pushes = 0;
  const flaky = options => {
    const run = quiet$(options);
    return (strings, ...args) => {
      if (strings[0].startsWith('git push') && ++pushes === 1) return { code: 128, stderr: 'fatal: gnutls_handshake() failed: The TLS connection was non-properly terminated.' };
      return run(strings, ...args);
    };
  };
  const result = await preserve(work, { $: flaky });
  assert.equal(pushes, 2);
  assert.equal(git(remote, 'rev-parse', BRANCH), head);
  assert.deepEqual(result.skipped, ['dist/output.bin']);
  assert.match(describePreservedWork(result), /output.bin/);
});

test('diverged history goes to recovery without moving either PR head, behind-only history stays put', async () => {
  const { remote, work, head } = await prBranch();
  const [published] = commitWork(work);
  git(work, 'push', '-q', 'origin', BRANCH);
  git(work, 'reset', '--hard', head);
  assert.equal((await preserve(work)).pushed, false);
  assert.deepEqual(remoteBranches(remote), [BRANCH]);
  git(work, 'commit', '-qm', 'different local work', '--allow-empty');
  const local = git(work, 'rev-parse', 'HEAD');
  const result = await preserve(work);
  assert.equal(git(work, 'rev-parse', 'HEAD'), local);
  assert.equal(git(remote, 'rev-parse', BRANCH), published);
  assert.equal(git(remote, 'rev-parse', `recovery/${BRANCH}`), local);
  assert.ok(describePreservedWork(result).includes(local));
  assert.match(describePreservedWork(result), /recovery\//);
});

test('when both pushes fail, keep a local recovery ref and name every stranded commit', async () => {
  const { remote, work, head } = await prBranch();
  const commits = commitWork(work, 2);
  await writeFile(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const result = await preserve(work);
  assert.equal(result.pushed, false);
  assert.equal(git(work, 'rev-parse', `recovery/${BRANCH}`), commits.at(-1));
  assert.equal(git(remote, 'rev-parse', BRANCH), head);
  const note = describePreservedWork(result);
  assert.match(note, /local.*recovery\//i);
  for (const sha of commits) assert.ok(note.includes(sha));
});

test('a filtered snapshot preserves earlier commits and lists them separately', async () => {
  const { work, remote } = await prBranch();
  const [head] = commitWork(work);
  await leaveWork(work);
  const result = await preserve(work);
  assert.equal(git(remote, 'rev-parse', BRANCH + '^'), head);
  assert.equal(result.committed, true);
  assert.ok(describePreservedWork(result).includes(head));
  assert.match(describePreservedWork(result), /uncommitted changes/i);
});

test('offline fallback reports cached evidence to the issue and PR, even without attached logs', async () => {
  const { notifyIssueAboutPrePullRequestFailure } = await import('../src/lib/cli/solve/pre-pr-failure-notifier.mjs');
  const { work } = await prBranch();
  const commits = commitWork(work, 2);
  const offline = options => {
    const run = quiet$(options);
    return (strings, ...args) => (/^git (fetch|push)/.test(strings[0]) ? { code: 128, stderr: 'Transport unavailable' } : run(strings, ...args));
  };
  const result = await preserve(work, { $: offline });
  assert.equal(result.pushed, false);
  assert.equal(git(work, 'rev-parse', `recovery/${BRANCH}`), commits.at(-1));
  assert.deepEqual(result.unpushedCommits, commits);
  const failurePreservationNote = preservationNote(result);
  assert.match(failurePreservationNote, /could not be verified/);
  for (const withLogs of [true, false]) {
    const globalState = { owner: 'example', repo: 'repo', issueNumber: 1, prNumber: withLogs ? 2 : null, failurePreservationNote };
    let comment;
    const capture = async ({ body, errorMessage }) => {
      comment = body || errorMessage;
      return { ok: true };
    };
    const reported = await notifyIssueAboutPrePullRequestFailure({ code: 1, reason: 'Tool failed', globalState, shouldAttachLogs: withLogs, getLogFile: () => 'test.log', sanitizeLogContent: text => text, attachLogToGitHub: capture, postComment: capture });
    assert.equal(reported.notified, true);
    for (const sha of commits) assert.ok(comment.includes(sha));
    assert.match(comment, /not pushed/);
  }
});

test('missing tracking and remote refs retain local HEAD without claiming it was published', async () => {
  const { work, remote } = await prBranch();
  const [head] = commitWork(work);
  git(remote, 'update-ref', '-d', `refs/heads/${BRANCH}`);
  git(work, 'update-ref', '-d', `refs/remotes/origin/${BRANCH}`);
  const result = await preserve(work);
  assert.equal(result.unverifiedHead, head);
  assert.equal(git(work, 'rev-parse', `recovery/${BRANCH}`), head);
  assert.deepEqual(remoteBranches(remote), []);
  assert.ok(preservationNote(result).includes(head));
});

test('recovery-only and local-only policies also apply to pre-existing commits', async () => {
  const { work, remote, head } = await prBranch();
  const [local] = commitWork(work);
  const localOnly = await preserve(work, { push: false });
  assert.equal(localOnly.pushed, false);
  assert.equal(git(remote, 'rev-parse', BRANCH), head);
  const recovery = await preserve(work, { useRecoveryBranch: true });
  assert.equal(recovery.pushed, true);
  assert.equal(git(remote, 'rev-parse', BRANCH), head);
  assert.equal(git(remote, 'rev-parse', `recovery/${BRANCH}`), local);
});

test('a stale tracking ref cannot recreate a deleted PR branch or replace an earlier recovery', async () => {
  const { work, remote, head } = await prBranch();
  git(work, 'branch', `recovery/${BRANCH}`);
  const [local] = commitWork(work);
  git(remote, 'update-ref', '-d', `refs/heads/${BRANCH}`);
  const result = await preserve(work);
  assert.equal(git(work, 'rev-parse', `recovery/${BRANCH}`), head);
  assert.deepEqual(remoteBranches(remote), [result.recoveryBranch]);
  assert.equal(git(remote, 'rev-parse', result.recoveryBranch), local);
  assert.ok(preservationNote(result).includes(local));
});

test('preserves binary evidence while explaining GitHub oversize exclusions', async () => {
  const { work, remote } = await prBranch();
  await mkdir(join(work, 'docs'));
  const image = Buffer.from([137, 80, 78, 71, 0, 10]);
  await writeFile(join(work, 'docs', 'after screen.png'), image);
  const result = await preserve(work);
  assert.equal(result.pushed, true);
  assert.deepEqual(execFileSync('git', ['show', BRANCH + ':docs/after screen.png'], { cwd: remote }), image);
  const file = join(work, 'large.pdf');
  await writeFile(file, '');
  await truncate(file, 100 * 1024 ** 2 + 1);
  const classified = await classifyUntrackedFiles(work, ['large.pdf', '.claude/worktrees/agent-x/scratch', 'dist/app.bin']);
  assert.deepEqual(
    classified.exclusions.map(item => item.reason),
    ['over GitHub’s 100 MB file limit (104857601 bytes)', 'AI tool state', 'in build output dir dist/']
  );
  assert.deepEqual((await classifyUntrackedFiles(work, ['large.pdf'], { github: false })).keep, ['large.pdf']);
});

test('auto-commit removes new undeclared gitlinks and scratch worktrees only', async () => {
  const { work } = await prBranch();
  await ensureAiToolScratchIgnored(work, silentLog);
  for (const name of ['other repo', 'declared', '.claude/worktrees/agent-x']) {
    const path = join(work, name);
    await mkdir(path, { recursive: true });
    git(path, 'init', '-q');
    git(path, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'test');
  }
  await writeFile(join(work, '.gitmodules'), '[submodule "valid"]\n path = declared\n url = ../declared\n');
  const lines = [];
  const result = await stageAgentChanges({ $: quiet$, tempDir: work, log: async line => lines.push(line) });
  assert.equal(result.code, 0);
  assert.match(lines.join(' '), /undeclared gitlink other repo/);
  assert.equal(git(work, 'diff', '--cached', '--name-only'), '.gitmodules\ndeclared');
  assert.equal(filterAiToolScratchFromStatus(' M .claude/worktrees/agent-x\n?? .claude/worktrees/agent-y\n M real'), ' M real');
});

test('recovery refuses incomplete work inventories without moving either branch', async () => {
  const { work, remote, head } = await prBranch();
  await leaveWork(work);
  for (const command of ['git status', 'git ls-files', 'git diff --cached', 'git write-tree']) {
    const result = await preserve(work, {
      $: options => {
        const run = quiet$(options);
        return (strings, ...values) => (strings.join('').includes(command) ? { code: 0, stdout: '', captureStatus: { stdout: 'truncated' } } : run(strings, ...values));
      },
    });
    assert.equal(result.unavailable, true, command);
    assert.equal(result.pushed, false, command);
    assert.match(preservationNote(result), /incomplete/, command);
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
    assert.equal(git(remote, 'rev-parse', BRANCH), head);
  }
});

test('a zero push exit with stale readback keeps the local commit and flags uncertainty', async () => {
  const { work, remote, head } = await prBranch();
  await leaveWork(work);
  let sends = 0;
  const result = await preserve(work, {
    $: options => {
      const run = quiet$(options);
      return (strings, ...values) => {
        if (strings[0].startsWith('git push')) {
          sends++;
          return { code: 0, stdout: '' };
        }
        return run(strings, ...values);
      };
    },
  });
  assert.equal(sends, 1);
  assert.equal(result.pushUnconfirmed, true);
  assert.equal(result.pushed, false);
  assert.equal(git(work, 'rev-parse', 'HEAD'), result.commit);
  assert.equal(git(remote, 'rev-parse', BRANCH), head);
  assert.match(preservationNote(result), /Verify the remote ref/);
});

test('recovery keeps a pre-existing private index and survives a failed log sink', async () => {
  const { work, remote } = await prBranch();
  const previous = join(work, '.git', 'hive-mind-recovery.index');
  await writeFile(previous, 'other attempt');
  await leaveWork(work);
  const result = await preserve(work, {
    log: async () => {
      throw new Error('log failed');
    },
  });
  assert.equal(result.pushed, true);
  assert.equal(result.logFailed, true);
  assert.equal(git(remote, 'rev-parse', BRANCH), result.commit);
  assert.equal(await readFile(previous, 'utf8'), 'other attempt');
});

test('a concurrently created recovery ref is never overwritten', async () => {
  const { work, head } = await prBranch();
  await leaveWork(work);
  const result = await preserve(work, {
    useRecoveryBranch: true,
    push: false,
    $: options => {
      const run = quiet$(options);
      return (strings, ...values) => {
        if (strings[0].startsWith('git update-ref')) git(work, 'branch', 'recovery/' + BRANCH, head);
        return run(strings, ...values);
      };
    },
  });
  assert.equal(git(work, 'rev-parse', 'recovery/' + BRANCH), head);
  assert.equal(result.committed, false);
  assert.match(preservationNote(result), /incomplete/);
});
