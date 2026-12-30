import { readArchiveMetadata } from '../../../lib/github/manager/archive.mjs';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ghWithRateLimitRetry } from '../../../lib/github/rate-limit.mjs';

import { retryFreshClone } from '../../../lib/git/fresh-clone.mjs';
import { wrapRunnerWithTransientRetry } from '../../../lib/github/operation-retry.mjs';

const run = promisify(execFile);
const runGit = wrapRunnerWithTransientRetry(run);
const pushOnce = wrapRunnerWithTransientRetry(run, { maxAttempts: 1 });
export const archiveRepoPattern = /^[a-z\d][a-z\d-]*\/(?!\.{1,2}$)[a-z\d_.-]+$/i;
export const archiveRevisionPattern = /^sha256:([a-f\d]{64})$/;

export function publishedRevisionName(archive, revision) {
  return `${archive}.${archiveRevisionPattern.exec(revision)[1]}`;
}

export async function archiveRepo(repository) {
  try {
    return await ghWithRateLimitRetry(
      async () => {
        const { stdout } = await readArchiveMetadata(run, repository);
        const result = JSON.parse(stdout);
        const branch = result.default_branch;
        if (result.message != null || result.error != null || result.errors != null || result.full_name?.toLowerCase() !== repository || typeof branch !== 'string' || !branch || branch.startsWith('-') || !['private', 'internal', 'public'].includes(result.visibility)) throw new Error();
        await run('git', ['check-ref-format', `refs/heads/${branch}`], { timeout: 5000 });
        return result;
      },
      { retryTruncatedReply: true }
    );
  } catch {
    throw new Error(`Could not verify GitHub repository ${repository}.`);
  }
}

export async function openArchiveGit(destination, branch, work) {
  const remote = `https://github.com/${destination}.git`;
  const repo = join(work, 'archive.git');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'].includes(key)));
  const gitBytes = async (args, cwd = repo, maxBuffer = 1024 * 1024) => (await (args[0] === 'push' ? pushOnce : runGit)('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout: 180_000, maxBuffer, encoding: 'buffer' })).stdout;
  const git = async (...args) => (await gitBytes(...args)).toString('utf8').trim();
  await retryFreshClone(repo, () => git(['clone', '--bare', '--filter=blob:none', '--depth=1', '--single-branch', '--branch', branch, '--', remote, repo], work));
  // A Git pushInsteadOf override may route the write away from the reviewed repository.
  const urls = [remote, `git@github.com:${destination}.git`, `ssh://git@github.com/${destination}.git`];
  const fetchUrl = await git(['remote', 'get-url', '--all', 'origin']);
  const pushUrl = await git(['remote', 'get-url', '--push', '--all', 'origin']);
  const offline = env.GIT_ALLOW_PROTOCOL === 'file' && /^file:\/\/\/[^\r\n]+$/.test(fetchUrl) && pushUrl === fetchUrl;
  if (!offline && (!urls.includes(fetchUrl) || !urls.includes(pushUrl))) throw new Error('The archive remote does not match the reviewed destination.');
  const base = await git(['rev-parse', '--verify', 'HEAD']);
  return { git, gitBytes, base, remote };
}

export async function confirmArchiveHead(git, remote, branch, commit, { push = false } = {}) {
  const ref = `refs/heads/${branch}`;
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Invalid archive commit.');
  if (push) {
    // A lost response may follow a successful write. Resolve both outcomes by readback.
    await git(['push', '--', remote, `${commit}:${ref}`]).catch(() => null);
  }
  const observed = await git(['ls-remote', '--exit-code', '--refs', '--', remote, ref]).catch(() => null);
  if (observed !== `${commit}\t${ref}`) throw new Error('Archive publication could not be confirmed. Check the destination branch before retrying.');
}

export async function stageRevisionMarkers(git, work, revisions) {
  if (!revisions.length) return;
  const marker = join(work, 'empty');
  await writeFile(marker, '', { mode: 0o600, flag: 'wx' });
  const empty = await git(['hash-object', '--no-filters', '-w', '--', marker]);
  for (const revision of revisions) await git(['update-index', '--add', '--cacheinfo', `100644,${empty},${revision}`]);
}

// The index format is an empty, non-executable GitHub blob per revision.
export function requireRevisionMarker(mode, oid) {
  if (mode !== '100644' || oid !== 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391') throw new Error('Invalid published session index marker.');
}

export async function publishedArchiveRevisions(source, destination) {
  const { default_branch: branch } = await archiveRepo(destination);
  const work = await mkdtemp(join(tmpdir(), 'hive-archive-index-'));
  try {
    const { git, base } = await openArchiveGit(destination, branch, work);
    const prefix = `${source}/.published/`;
    const listing = await git(['ls-tree', '-r', base, '--', prefix], undefined, 16 * 1024 * 1024);
    const revisions = new Set();
    for (const entry of listing.split('\n').filter(Boolean)) {
      const [, mode, oid, path] = /^(\d+) blob ([a-f\d]+)\t(.+)$/.exec(entry) ?? [];
      requireRevisionMarker(mode, oid);
      if (!path.startsWith(prefix)) throw new Error('Invalid published session index path.');
      revisions.add(path.slice(prefix.length));
    }
    return revisions;
  } catch {
    throw new Error(`Could not read the published session index for ${source} in ${destination}.`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
