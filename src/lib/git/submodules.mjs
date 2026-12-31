// Visit only initialized gitlinks. Never run a URL or submodule update command
// taken from the working tree. A configured fork isn't proof of publication on
// the upstream named by the parent.
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { completeGitOutput } from './verified-output.mjs';

const text = result => (completeGitOutput(result) ? result.stdout.toString().trim() : '');
const records = result => result.stdout.toString().split('\0').filter(Boolean);
const checked = result => {
  if (!completeGitOutput(result)) throw new Error('Submodule inspection failed');
  return records(result);
};
const runner = ($, cwd) => $({ cwd, mirror: false, signal: AbortSignal.timeout(60000) });
async function exists(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}
export async function inspectSubmodules({ tempDir, $, depth = 0, verify = false }) {
  const config = await exists(join(tempDir, '.gitmodules'));
  if (!config) return [];
  if (!config.isFile() || depth >= 24) throw new Error('Unsafe submodule layout');
  const git = runner($, tempDir);
  const root = await realpath(tempDir);
  const links = new Map();
  for (const entry of checked(await git`git ls-tree -rz HEAD`)) {
    const match = /^160000 commit ([a-f0-9]+)\t(.+)$/s.exec(entry);
    if (match) links.set(match[2], match[1]);
  }
  const settings = await git`git config --blob HEAD:.gitmodules -z --get-regexp ${'^submodule[.].*[.]path$'}`;
  if (!links.size) return [];
  const modules = [];
  for (const entry of checked(settings)) {
    const split = entry.indexOf('\n');
    const path = entry.slice(split + 1);
    const key = entry.slice(0, split - 4) + 'url';
    const base = links.get(path);
    if (!base) continue;
    links.delete(path);
    const dir = join(root, path);
    const marker = await exists(join(dir, '.git'));
    if (!marker) {
      if (verify) modules.push({ path, base, missing: true });
      continue;
    }
    if ((!marker.isDirectory() && !marker.isFile()) || (await realpath(dir)) !== dir) throw new Error('Unsafe submodule checkout');
    const child = runner($, dir);
    const head = text(await child`git rev-parse --verify HEAD^{commit}`);
    if (!head || text(await child`git rev-parse --show-toplevel`) !== dir) throw new Error('Invalid submodule checkout');
    const declared = text(await git`git config --blob HEAD:.gitmodules --get ${key}`);
    const registered = text(await git`git config --local --get ${key}`);
    const push = text(await child`git remote get-url --push --all origin`);
    const fetch = text(await child`git remote get-url origin`);
    const trusted = Boolean(registered && declared === registered && fetch === registered && push === registered && !push.includes('\n'));
    const changes = checked(await child`git status --porcelain --untracked-files=all --no-renames -z`);
    const local = await child`git rev-list HEAD --branches --not --remotes`;
    if (!completeGitOutput(local)) throw new Error('Cannot inspect submodule history');
    const commits = text(local).split('\n').filter(Boolean);
    let published = false;
    if (verify && trusted) {
      const remote = await child`git ls-remote --refs origin`;
      if (completeGitOutput(remote)) {
        const advertised = new Set(
          remote.stdout
            .toString()
            .split('\n')
            .map(row => row.split('\t')[0])
        );
        const containing = await child`git for-each-ref --format=${'%(objectname)'} --contains ${base} refs/remotes/origin`;
        published =
          advertised.has(base) ||
          text(containing)
            .split('\n')
            .some(sha => sha && advertised.has(sha));
      }
    }
    modules.push({ dir, path, head, base, trusted, published, changes, commits });
  }
  for (const path of links.keys()) modules.push({ path, missing: true });
  return modules;
}

export async function submoduleStatus({ tempDir, $, depth = 0, verify = false, prefix = '' }) {
  const result = [];
  for (const module of await inspectSubmodules({ tempDir, $, depth, verify })) {
    const path = prefix + module.path;
    if (module.missing) {
      result.push(path + ' (submodule unavailable)');
      continue;
    }
    const nested = await submoduleStatus({ tempDir: module.dir, $, depth: depth + 1, verify, prefix: path + '/' });
    if (verify && (!module.published || module.head !== module.base)) {
      result.push(path + ' (verify upstream submodule PR and commit ' + module.base + ')');
    }
    for (const change of module.changes) result.push(change.slice(0, 3) + path + '/' + change.slice(3));
    for (const sha of module.commits) result.push(path + ' (local commit ' + sha + ')');
    result.push(...nested);
  }
  return result;
}
