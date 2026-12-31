import { retainPublication } from './retention.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { parse } from 'yaml';
import semver from 'semver';

async function config(root, name) {
  const path = join(root, name);
  try {
    const stat = await fs.lstat(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Unsupported publication policy file ' + name);
    return await fs.readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function publicationLimit(root, run, artifacts = {}) {
  const setting = Number(process.env.HIVE_MIND_DEVELOPMENT_LOG_MAX_KIB || 500);
  if (!Number.isSafeInteger(setting) || setting <= 0) throw new Error('Invalid HIVE_MIND_DEVELOPMENT_LOG_MAX_KIB');
  let limit = setting;
  const hooks = parse((await config(root, '.pre-commit-config.yaml')) ?? (await config(root, '.pre-commit-config.yml')) ?? '')?.repos || [];
  // Recheck the configured tool after clone. A hook may run in its own
  // environment, so keep this warning separate from Git's commit outcome.
  if (hooks.length) {
    const result = await run`pre-commit --version`.catch(error => error);
    if (result.code !== 0) artifacts.hookWarnings = [diagnoseFailure('Development log pre-commit probe', result)];
  }
  for (const repo of hooks)
    for (const hook of repo.hooks || []) {
      if (hook.id !== 'check-added-large-files') continue;
      const args = (hook.args || []).join(' ');
      const value = args.match(/--maxkb(?:=|\s+)(\d+)/);
      limit = Math.min(limit, Number(value?.[1] ?? 500));
    }
  const pkg = JSON.parse((await config(root, 'package.json')) || '{}');
  const manager = pkg.devEngines?.packageManager;
  const required = manager?.name || pkg.packageManager?.split('@')[0] || (pkg.engines?.npm ? 'npm' : null);
  if (required) {
    if (!['npm', 'pnpm', 'yarn', 'bun'].includes(required)) throw new Error('Unsupported package manager for development-log hooks');
    const result = await run`${required} --version`;
    const installed = result.stdout?.toString().trim() || '';
    const range = manager?.version || pkg.packageManager?.split('@')[1]?.split('+')[0] || pkg.engines?.[required];
    if (result.code !== 0 || (range && !semver.satisfies(installed, range))) throw new Error('Development-log hook prerequisite ' + required + ' ' + (range || '') + ' unavailable (installed ' + (semver.valid(installed) || 'unknown') + ')');
  }
  return limit * 1024;
}

async function ignored(run, file) {
  const result = await run`git check-ignore --no-index --quiet -- ${file}`;
  if (result.code !== 0 && result.code !== 1) throw new Error('Could not determine development-log ignore policy');
  return result.code === 0;
}

// Only operate on the already sanitized, rescanned private publication tree.
export async function preparePublication(root, run, tree, artifacts, { attachment = false } = {}) {
  const metadata = artifacts.metadataRelativePath;
  // Keep the verified copy out of the commit, index and working tree.
  // Pin the object before exposing its ID, independently of branch tips.
  const preserve = async path => {
    await retainPublication(root);
    const result = await run`git hash-object -w --no-filters -- ${path}`;
    const oid = result.stdout?.toString().trim();
    if (result.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new Error('Unable to preserve sanitized log locally');
    const ref = 'refs/hive-mind/evidence/' + oid;
    if ((await run`git update-ref ${ref} ${oid}`).code !== 0) throw new Error('Unable to pin sanitized log');
    return { storage: 'local Git object database', oid, ref, availability: 'Worker retained pending verified retrieval. No external copy confirmed.' };
  };
  // An explicit attachment must not be reduced to a metadata-only push.
  // Honor the ignore policy and retain the verified bytes privately.
  const excluded = await ignored(run, metadata);
  if (attachment && artifacts.copiedLogRelativePath && (excluded || (await ignored(run, artifacts.copiedLogRelativePath)))) {
    artifacts.retainedAttachment = await preserve(join(tree, artifacts.copiedLogRelativePath));
    return [];
  }
  if (excluded) return [];
  const limit = await publicationLimit(root, run, artifacts);
  const paths = [metadata];
  const omitted = [];
  const select = async file => {
    if (!file || (await ignored(run, file))) return null;
    const path = join(tree, file);
    const { size } = await fs.stat(path);
    if (size > limit) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      omitted.push({ name: file.split('/').at(-1), bytes: size, sha256: hash.digest('hex'), reason: 'size-limit', artifact: await preserve(path) });
      return null;
    }
    // Compress only the verified text copy. Keep the original line endings,
    // including terminal blanks. Git checks the final staged paths below.
    const content = await fs.readFile(path);
    if (/[ \t]+\r?$/m.test(content.toString()) || /\n\r?\n$/.test(content.toString())) {
      const compressed = await promisify(gzip)(content);
      const archive = file + '.gz';
      if (compressed.length > limit || (await ignored(run, archive))) {
        omitted.push({ name: file.split('/').at(-1), bytes: size, reason: 'archive-unavailable', artifact: await preserve(path) });
        return null;
      }
      await fs.writeFile(join(tree, archive), compressed, { flag: 'wx', mode: 0o600 });
      file = archive;
    }
    paths.push(file);
    return file;
  };
  artifacts.copiedLogRelativePath = await select(artifacts.copiedLogRelativePath);
  const files = [];
  for (const original of artifacts.sessionFiles) {
    const file = await select(original.replace(/^\.\//, ''));
    if (file) files.push('./' + file);
  }
  artifacts.sessionFiles = files;
  artifacts.omitted = omitted;
  const manifest = JSON.parse(await fs.readFile(join(tree, metadata), 'utf8'));
  Object.assign(manifest.artifacts, { solveLog: artifacts.copiedLogRelativePath ? './' + artifacts.copiedLogRelativePath : null, sessionFiles: files, omitted });
  const json = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(json) > limit) throw new Error('Development-log manifest exceeds target size limit');
  await fs.writeFile(join(tree, metadata), json);
  const status = await run`git status --porcelain --untracked-files=all -- ${paths}`;
  if (status.code !== 0 || status.stdout?.toString().trim()) throw new Error('Cannot safely replace locally modified development-log paths');
  return paths;
}

// Filters and hooks run after sanitization. Inspect the exact object we are
// about to push, even if the worktree is clean and every hook exited zero.
export async function verifyPublicationCommit(git, sha, paths, hashes, { existing = false } = {}) {
  const ids = String(hashes.stdout).trim().split(/\r?\n/);
  const expected = new Set(paths.map((file, index) => '100644 blob ' + ids[index] + '\t' + file));
  const tree = await git`git ls-tree -rz --full-tree ${sha} -- ${paths}`;
  const changes = existing ? null : await git`git diff-tree --no-commit-id --no-renames --root -r -z --name-only ${sha}`;
  const records = result => (result.code === 0 && !result.signal && !result.killed && !result.error && String(result.stdout).endsWith('\0') ? String(result.stdout).slice(0, -1).split('\0') : []);
  const blobs = records(tree);
  const files = existing ? paths : records(changes);
  if (hashes.signal || hashes.error || hashes.killed || ids.length !== paths.length || blobs.length !== paths.length || !blobs.every(blob => expected.delete(blob)) || !files.length || !files.every(file => paths.includes(file))) {
    throw new Error('Committed evidence differs from sanitized publication or could not be verified. Push skipped. Inspect local commit ' + sha);
  }
}
