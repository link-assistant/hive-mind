/**
 * @hive-mind-test-suite default
 */

import { containerEvidencePending, evidencePending, retainPublication } from '../src/lib/github/logs/retention.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { collectAndCommitDevelopmentLogArtifacts } from '../src/lib/github/logs/development-log.mjs';

test('publication only commits its own session files and preserves evidence after a hook rejects a retry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hive-development-publication-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repositoryPath = join(root, 'repo');
  const logFile = join(root, 'solve.log');
  const relativeDirectory = 'dev/log/issues/4238/pulls/4239';
  const evidenceDirectory = join(repositoryPath, relativeDirectory);
  const sessionDirectory = join(evidenceDirectory, 'sessions', 'test-session');
  const trackedGzip = join(evidenceDirectory, 'job.log.gz');
  const trackedText = join(evidenceDirectory, 'local-ci.log');
  const ignoredFile = join(evidenceDirectory, 'ignored.txt');
  const stagedFile = join(evidenceDirectory, 'staged.txt');
  const userFile = join(sessionDirectory, 'local-evidence.txt');
  const source = 'CI job completed\n';
  const publicId = 'c142405f87321d3677f407d50928a03b712e40be';
  const compressed = gzipSync(source);
  compressed[3] |= 0x10;
  const archive = Buffer.concat([compressed.subarray(0, 10), Buffer.from(` ${publicId}\n\0`), compressed.subarray(10)]);
  assert.equal(gunzipSync(archive).toString(), source);

  await mkdir(sessionDirectory, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repositoryPath, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Publication Test');
  git('config', 'user.email', 'publication@example.test');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(repositoryPath, '.gitignore'), 'ignored.txt\n');
  await writeFile(trackedGzip, archive);
  await writeFile(trackedText, `Revision ${publicId} passed.\n`);
  git('add', '.');
  git('commit', '-qm', 'Commit evidence');
  await writeFile(ignoredFile, 'local diagnostics\n');
  await writeFile(stagedFile, 'work awaiting its own commit\n');
  await writeFile(userFile, 'evidence written separately\n');
  git('add', '--', stagedFile);
  const beforeStatus = git('status', '--porcelain', '--untracked-files=all');
  const beforeIndex = git('diff', '--cached');
  const publish = (sessionId = 'test-session', branchName, failReset = false) =>
    collectAndCommitDevelopmentLogArtifacts({
      enabled: true,
      repositoryPath,
      logFile,
      issueNumber: 4238,
      prNumber: 4239,
      tool: 'test',
      sessionId,
      branchName,
      $:
        ({ cwd }) =>
        async (strings, ...values) => {
          const [, ...args] = strings.flatMap((part, index) => [...part.trim().split(/\s+/).filter(Boolean), ...[values[index]].flat().filter(value => value !== undefined)]);
          if (strings[0] === 'pre-commit --version') return { code: 127, stderr: 'pre-commit missing' };
          if (strings[1] === ' --version' && values[0] === 'npm') return { code: 0, stdout: '11.21.3' };
          if (failReset && args[0] === 'reset') return { code: 128, stderr: 'Unable to update index' };
          const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
          return { code: result.status, stdout: result.stdout, stderr: result.stderr };
        },
    });

  await writeFile(logFile, source);
  assert.equal((await publish()).committed, true);
  const changedPaths = git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim().split('\n');
  assert.deepEqual(changedPaths, [`${relativeDirectory}/sessions/test-session/metadata.json`, `${relativeDirectory}/sessions/test-session/solve.log`]);
  const metadataPath = join(sessionDirectory, 'metadata.json');
  const metadata = await readFile(metadataPath);

  await writeFile(logFile, 'process output \n\n');
  const compressedResult = await publish('whitespace');
  assert.equal(compressedResult.committed, true);
  assert.equal(gunzipSync(await readFile(join(repositoryPath, compressedResult.copiedLogRelativePath))).toString(), 'process output \n\n');
  git('diff', '--check', 'HEAD^', 'HEAD');
  await writeFile(logFile, 'a'.repeat(501 * 1024) + '\n');
  const large = await publish('large');
  assert.equal(large.committed, true);
  assert.equal(large.copiedLogRelativePath, null);
  assert.equal(large.omitted[0].reason, 'size-limit');
  assert.equal(large.omitted[0].sha256.length, 64);
  assert.ok(await evidencePending(repositoryPath));
  git('gc', '--prune=now');
  assert.equal(git('rev-parse', large.omitted[0].artifact.ref).trim(), large.omitted[0].artifact.oid);
  assert.equal(git('cat-file', 'blob', large.omitted[0].artifact.oid), await readFile(logFile, 'utf8'));
  await writeFile(join(repositoryPath, '.gitignore'), 'ignored.txt\n**/sessions/ignored/\n');
  assert.equal((await publish('ignored')).skipped, 'ignored');
  await writeFile(join(repositoryPath, '.gitignore'), 'ignored.txt\n**/sessions/test-session/\n');
  assert.equal((await publish()).skipped, 'ignored');
  assert.deepEqual(await readFile(metadataPath), metadata);
  await writeFile(join(repositoryPath, 'package.json'), JSON.stringify({ devEngines: { packageManager: { name: 'npm', version: '>=12.2.3' } } }));
  const mismatch = await publish('bad-manager');
  assert.equal(mismatch.skipped, 'error');
  assert.match(mismatch.diagnosis.message, /npm >=12.2.3 unavailable/);
  await rm(join(repositoryPath, 'package.json'));
  await writeFile(join(repositoryPath, '.gitignore'), 'ignored.txt\n');
  await writeFile(join(repositoryPath, '.pre-commit-config.yaml'), 'repos: [{repo: local, hooks: [{id: check-added-large-files, args: [--maxkb=2]}]}]\n');
  await writeFile(logFile, 'z'.repeat(2100));
  const smaller = await publish('smaller');
  assert.equal(smaller.omitted[0].bytes, 2100);
  assert.match(smaller.hookWarnings[0].message, /pre-commit missing/);
  await rm(join(repositoryPath, '.pre-commit-config.yaml'));
  const remote = join(root, 'remote.git');
  git('init', '--bare', '-q', remote);
  git('remote', 'add', 'origin', remote);
  const current = git('branch', '--show-current').trim();
  const pushed = await publish('verified', current);
  assert.equal(pushed.pushed, true, pushed.diagnosis?.message);
  assert.equal(git('--git-dir=' + remote, 'rev-parse', 'refs/heads/' + current).trim(), pushed.commitSha);
  const other = await publish('unexpected', 'wrong-branch');
  assert.equal(other.committed, true);
  assert.equal(other.pushed, false);
  assert.equal(git('ls-remote', 'origin', 'refs/heads/wrong-branch'), '');
  const hooks = join(root, 'hooks');
  await mkdir(hooks);
  await writeFile(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  git('config', 'core.hooksPath', hooks);
  await writeFile(logFile, 'additional session output\n');
  const rejected = await publish();
  assert.equal(rejected.committed, false);
  assert.equal(rejected.discarded, true);

  assert.deepEqual(await readFile(metadataPath), metadata);
  assert.equal(await readFile(join(sessionDirectory, 'solve.log'), 'utf8'), source);
  assert.deepEqual(await readFile(trackedGzip), archive);
  assert.equal(await readFile(trackedText, 'utf8'), `Revision ${publicId} passed.\n`);
  assert.equal(await readFile(userFile, 'utf8'), 'evidence written separately\n');
  assert.equal(await readFile(ignoredFile, 'utf8'), 'local diagnostics\n');
  assert.equal(git('diff', '--cached'), beforeIndex);
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), beforeStatus);

  const outsideDirectory = join(root, 'outside');
  await mkdir(outsideDirectory);
  await symlink(outsideDirectory, join(evidenceDirectory, 'sessions', 'redirected'), 'dir');
  const redirected = await publish('redirected');
  assert.equal(redirected.skipped, 'error');
  assert.match(redirected.error.message, /Expected a regular directory/);
  assert.deepEqual(await readdir(outsideDirectory), []);
  await writeFile(join(hooks, 'pre-commit'), '#!/bin/sh\necho "Hook error API_TOKEN=SYNTHETIC_SECRET_123456789" >&2\nexit 1\n');
  const failed = await publish('unstage', undefined, true);
  assert.equal(failed.discarded, false);
  assert.match(failed.diagnosis.message, /Hook error/);
  assert.doesNotMatch(failed.diagnosis.message, /SYNTHETIC_SECRET/);
  assert.match(failed.diagnosis.secondary[0].message, /Unable to update index/);
  assert.match(git('diff', '--cached', '--name-only'), /unstage/);
});

test('pending verification protects both linked and primary worktrees', async t => {
  const root = await mkdtemp(join(tmpdir(), 'retained worktrees '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primary = join(root, 'primary');
  const linked = join(root, 'linked');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q', primary);
  git('-C', primary, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
  git('-C', primary, 'worktree', 'add', '-q', '--detach', linked);
  const directory = git('-C', linked, 'rev-parse', '--absolute-git-dir').trimEnd();
  const reservation = join(directory, 'hive-mind-publication-check');
  assert.equal(await evidencePending(linked), false);
  await mkdir(reservation);
  assert.equal(await evidencePending(linked), true);
  assert.equal(await evidencePending(primary), true);
  await rm(reservation, { recursive: true });
  assert.equal(await evidencePending(primary), false);
  await retainPublication(linked);
  assert.equal(await evidencePending(linked), true);
  assert.equal(await evidencePending(primary), true);
  await writeFile(join(linked, '.git'), 'gitdir: ../primary/.git\n');
  await assert.rejects(retainPublication(linked));
  assert.equal(await evidencePending(linked), true);
});

test('automatic container deletion is blocked for retained evidence and incomplete inventories', async () => {
  assert.equal(await containerEvidencePending('task', async () => ({ stdout: 'A /tmp/repo/.git/hive-mind-pending-evidence\n' })), true);
  assert.equal(await containerEvidencePending('task', async () => ({ stdout: 'A /tmp/repo/.git/hive-mind-publication-check\n' })), true);
  assert.equal(
    await containerEvidencePending('task', async () => {
      throw new Error('closed');
    }),
    true
  );
  assert.equal(await containerEvidencePending('task', async () => ({ stdout: 'A /tmp/repo/.git/worktrees/task/hive-mind-publication-check\n' })), true);
  assert.equal(await containerEvidencePending('task', async () => ({ stdout: 'C /tmp/repo/.git/config\n' })), false);
});

test('verify the committed bytes before pushing even after a successful hook', async t => {
  const { $ } = await import('command-stream');
  const root = await mkdtemp(join(tmpdir(), 'publication hook '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repositoryPath = join(root, 'repo');
  await mkdir(repositoryPath);
  const git = (...args) => execFileSync('git', args, { cwd: repositoryPath, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Publication Test');
  git('config', 'user.email', 'publication@example.test');
  git('config', 'commit.gpgsign', 'false');
  const logFile = join(root, 'session.log');
  const relativeDirectory = 'dev/log/issues/4238/pulls/4239';
  const remote = join(root, 'repo.git');
  git('init', '--bare', '-q', remote);
  git('remote', 'add', 'origin', remote);
  const hooks = join(root, 'hooks');
  await mkdir(hooks);
  git('config', 'core.hooksPath', hooks);
  const current = git('branch', '--show-current').trim();
  const source = 'synthetic log\n';
  await writeFile(logFile, source);
  const publish = (sessionId, branchName) =>
    collectAndCommitDevelopmentLogArtifacts({
      enabled: true,
      repositoryPath,
      logFile,
      issueNumber: 4238,
      prNumber: 4239,
      tool: 'test',
      sessionId,
      branchName,
      $: options => $({ ...options, mirror: false }),
    });
  const pushed = await publish('first', current);
  assert.equal(pushed.pushed, true, pushed.diagnosis?.message);
  // A successful hook may still have replaced the sanitized bytes.
  const transformed = relativeDirectory + '/sessions/transformed/solve.log';
  await writeFile(
    join(hooks, 'pre-commit'),
    `#!/bin/sh
echo substituted > "${transformed}"
git add -- "${transformed}"
`,
    { mode: 0o755 }
  );
  const altered = await publish('transformed', current);
  assert.equal(altered.committed, true);
  assert.equal(altered.pushed, false);
  assert.match(altered.diagnosis.message, /committed evidence/i);
  assert.ok(await evidencePending(repositoryPath));
  await rm(join(hooks, 'pre-commit'));
  const later = await publish('retry', current);
  assert.equal(later.pushed, undefined);
  assert.match(later.diagnosis.message, /verification pending/i);
  assert.equal(git('--git-dir=' + remote, 'rev-parse', 'refs/heads/' + current).trim(), pushed.commitSha);
});

test('an unchanged index only counts as published with the exact sanitized blobs on the target', async () => {
  const { verifyPublicationCommit } = await import('../src/lib/github/logs/publication-policy.mjs');
  const hash = 'a'.repeat(40);
  const tree = { code: 0, stdout: '100644 blob ' + hash + '\tsolve.log\0' };
  const verify = reply => verifyPublicationCommit(async () => reply, 'b'.repeat(40), ['solve.log'], { code: 0, stdout: hash }, { existing: true });
  await verify(tree);
  for (const invalid of [
    { ...tree, signal: 'SIGTERM' },
    { ...tree, stdout: tree.stdout.replace(hash, 'c'.repeat(40)) },
    { ...tree, stdout: '' },
  ])
    await assert.rejects(verify(invalid), /could not be verified/);
});
