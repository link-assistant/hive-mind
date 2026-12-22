// Issue #4252 experiment: where does the failure auto-commit land?
import { execSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'command-stream';
import { commitUncommittedChangesOnCriticalError, describePreservedWork } from '../src/lib/git/critical-error-commit.mjs';

const git = (cwd, c) => execSync(`git ${c}`, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const q$ = o => $({ ...o, mirror: false });
const log = async m => console.log('   log>', m);
const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'hive-4252-'));
  const remote = join(root, 'remote.git'),
    work = join(root, 'work');
  await mkdir(work);
  execSync(`git init -q --bare ${remote}`);
  git(work, 'init -q');
  git(work, 'config user.name t');
  git(work, 'config user.email t@example.invalid');
  await writeFile(join(work, 'a.txt'), 'a\n');
  git(work, 'add a.txt');
  git(work, 'commit -qm a');
  git(work, 'branch -M issue-1-abc');
  git(work, `remote add origin ${remote}`);
  git(work, 'push -qu origin issue-1-abc');
  await writeFile(join(work, 'a.txt'), 'changed\n');
  await writeFile(join(work, 'new.md'), 'new\n');
  await writeFile(join(work, 'App.jar'), Buffer.from([0x50, 0x4b, 0, 0]));
  return { root, remote, work };
};
for (const scenario of ['direct', 'detached', 'rejected', 'requested']) {
  const { root, remote, work } = await setup();
  if (scenario === 'detached') git(work, 'checkout -q --detach');
  if (scenario === 'rejected') await writeFile(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho "protected branch hook declined" >&2\nexit 1\n', { mode: 0o755 });
  const r = await commitUncommittedChangesOnCriticalError({ tempDir: work, branchName: 'issue-1-abc', $: q$, log, reason: 'OOM (exit 137)', useRecoveryBranch: scenario === 'requested' });
  console.log(scenario, JSON.stringify({ ...r, commit: r.commit?.slice(0, 8) }));
  console.log('  remote branches:', git(remote, "for-each-ref '--format=%(refname:short)=%(objectname:short)' refs/heads").replace(/\n/g, ' '));
  console.log('  status:', JSON.stringify(git(work, 'status --porcelain')));
  console.log('  comment:', describePreservedWork(r));
  await rm(root, { recursive: true, force: true });
}
