/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { $ } from 'command-stream';
import { resolveUncommittedChangesTool } from '../src/lib/cli/solve/tool-uncommitted.mjs';
import * as claudeLib from '../src/lib/agents/tools/claude.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const workspace = async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent work '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  git(root, 'init', '-q', '--bare', remote);
  git(root, 'init', '-q', '-b', 'topic', work);
  git(work, 'config', 'user.name', 'Test');
  git(work, 'config', 'user.email', 'test@example.invalid');
  git(work, 'commit', '-qm', 'base', '--allow-empty');
  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', '-qu', 'origin', 'topic');
  return { work, remote };
};
const noop = async () => {};
const resolver = async tool => (await resolveUncommittedChangesTool({ argv: { tool, useAgentCommander: tool === 'agent-commander' }, claudeLib })).checkForUncommittedChanges;

for (const tool of ['claude', 'agent', 'codex', 'opencode', 'gemini', 'qwen', 'antigravity', 'agent-commander']) {
  test(tool + ' rejects missing, partial, signalled or failed status before staging', async t => {
    const check = await resolver(tool);
    const { work } = await workspace(t);
    for (const result of [{ code: 128, stdout: '', stderr: 'private-canary' }, { code: 0, stdout: '', captureStatus: { stdout: 'truncated' } }, { code: 0, stdout: '', signal: 'SIGKILL' }, { code: 0 }, null]) {
      const messages = [];
      const run =
        options =>
        (strings, ...args) => {
          const cmd = strings.join('');
          if (cmd.includes('git status')) {
            if (!result) throw new Error('private-canary');
            return result;
          }
          return $(options)(strings, ...args);
        };
      await assert.rejects(
        check(work, 'o', 'r', 'topic', run, line => messages.push(line), true),
        { code: 'WORKSPACE_UNVERIFIED' }
      );
      assert.doesNotMatch(messages.join(' '), /private-canary|No uncommitted changes/);
      assert.match(messages.join(' '), /status/);
    }
  });
}

test('watch and restart refuse to infer a clean tree from a missing repository', async t => {
  const { checkForUncommittedChanges, getUncommittedChangesDetails } = await import('../src/lib/github/solve/restart-shared.mjs');
  const root = await mkdtemp(join(tmpdir(), 'not-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const check of [checkForUncommittedChanges, getUncommittedChangesDetails]) await assert.rejects(check(root), { code: 'WORKSPACE_UNVERIFIED' });
});

test('explicit auto-commit checks the branch, staged inventory and exact remote ref', async t => {
  const { work, remote } = await workspace(t);
  const check = await resolver('antigravity');
  const head = git(work, 'rev-parse', 'HEAD');
  await mkdir(join(work, '.formal-ai'));
  await writeFile(join(work, '.formal-ai', 'scratch'), 'private');
  assert.equal(await check(work, 'o', 'r', 'topic', $, noop), false);
  await writeFile(join(work, 'file with spaces'), 'edited');
  assert.equal(await check(work, 'o', 'r', 'topic', $, noop), true);
  assert.equal(await check(work, 'o', 'r', 'topic', $, noop, false, false), false);
  await assert.rejects(check(work, 'o', 'r', 'wrong', $, noop, true), { code: 'WORKSPACE_UNVERIFIED' });
  assert.equal(git(work, 'rev-parse', 'HEAD'), head);
  assert.equal(git(work, 'diff', '--cached', '--name-only'), '');
  for (const command of ['git add', 'git diff --cached', 'git commit']) {
    const run =
      options =>
      (strings, ...args) =>
        strings[0].startsWith(command) ? { code: 0, stdout: '', captureStatus: { stdout: 'truncated' } } : $(options)(strings, ...args);
    await assert.rejects(check(work, 'o', 'r', 'topic', run, noop, true), { code: 'WORKSPACE_UNVERIFIED' });
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
  }
  let sends = 0;
  const lost =
    options =>
    async (strings, ...args) => {
      const result = await $(options)(strings, ...args);
      if (strings[0].startsWith('git push')) {
        sends++;
        throw new Error('lost reply');
      }
      return result;
    };
  assert.equal(await check(work, 'o', 'r', 'topic', lost, noop, true), false);
  assert.equal(sends, 1);
  assert.equal(git(remote, 'rev-parse', 'topic'), git(work, 'rev-parse', 'HEAD'));
  assert.equal(git(remote, 'ls-tree', '--name-only', 'topic'), 'file with spaces');
  assert.match(git(remote, 'log', '-1', '--format=%s', 'topic'), /Antigravity/);
});

test('unconfirmed push retains local work and cannot declare success', async t => {
  const { work, remote } = await workspace(t);
  const check = await resolver('agent-commander');
  const head = git(remote, 'rev-parse', 'topic');
  await writeFile(join(work, 'saved'), 'edited');
  const lines = [];
  let pushes = 0;
  const stale =
    options =>
    (strings, ...args) => {
      if (strings[0].startsWith('git push')) {
        pushes++;
        return { code: 0, stdout: '' };
      }
      return $(options)(strings, ...args);
    };
  await assert.rejects(
    check(work, 'o', 'r', 'topic', stale, line => lines.push(line), true),
    { code: 'WORKSPACE_UNVERIFIED' }
  );
  assert.equal(pushes, 1);
  assert.notEqual(git(work, 'rev-parse', 'HEAD'), head);
  assert.equal(git(remote, 'rev-parse', 'topic'), head);
  assert.doesNotMatch(lines.join(' '), /pushed successfully/);
});

test('linked worktrees keep private scratch out of auto-commits while retaining tracked derivation changes', async t => {
  const { work, remote } = await workspace(t);
  const stored = 'data/cache/derivations/versioned';
  await mkdir(join(work, 'data/cache/derivations'), { recursive: true });
  await writeFile(join(work, stored), 'before');
  git(work, 'add', '-f', stored);
  git(work, 'commit', '-qm', 'tracked derivation');
  const linked = work + '-linked';
  git(work, 'worktree', 'add', '-qb', 'linked', linked);
  await writeFile(join(linked, stored), 'after');
  await writeFile(join(linked, 'data/cache/derivations/private'), 'scratch');
  await mkdir(join(linked, '.formal-ai'));
  await writeFile(join(linked, '.formal-ai/private'), 'scratch');
  await writeFile(join(linked, 'new'), 'work');
  const check = await resolver('codex');
  assert.equal(await check(linked, 'o', 'r', 'linked', $, noop, true), false);
  assert.equal(git(remote, 'ls-tree', '-r', '--name-only', 'linked'), stored + '\nnew');
  assert.equal(git(remote, 'show', 'linked:' + stored), 'after');
});
