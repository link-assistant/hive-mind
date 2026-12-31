// Generate a portable package owner index. Read package metadata without
// importing dependencies or running install scripts, including other platforms.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import console from 'node:console';
import { fileURLToPath } from 'node:url';
import { collectDependencyRecords } from '../../src/lib/github/automation/dependency-freshness.mjs';

export const indexPath = 'docs/case-studies/issue-4461/dependency-sources.json';
export const validRepo = name => typeof name === 'string' && /^[a-zA-Z0-9][\w-]*\/[\w.-]+$/.test(name) && !name.includes('..');
export const gitLabProject = source => {
  const project = typeof source === 'string' && source.startsWith('gitlab.com/') && source.slice('gitlab.com/'.length);
  return validRepo(project) ? project : null;
};
export function repository(pkg) {
  for (const source of [pkg.repository?.url, pkg.repository, pkg.homepage, pkg.bugs?.url]) {
    if (typeof source !== 'string') continue;
    const gitlab = source.match(/^(?:git\+)?https:\/\/(gitlab\.com\/[\w-]+\/[\w.-]+)\/?(?:#readme)?$/i)?.[1]?.replace(/\.git$/i, '');
    if (gitLabProject(gitlab)) return gitlab;
    const repo = source.match(/^(?:(?:git\+)?(?:https?|git|ssh):\/\/(?:git@)?github\.com[/:]|git@github\.com:|github:)?([\w-]+\/[\w.-]+)(?:[/#]|$)/i)?.[1]?.replace(/\.git$/i, '');
    if (validRepo(repo)) return repo;
  }
  return null;
}

export function packages(lock) {
  return Object.entries(lock.packages)
    .filter(([path]) => path)
    .map(([path, meta]) => ({ name: meta.name || path.split('node_modules/').at(-1), version: meta.version, path }));
}

const external = { 'link-cli': 'link-foundation/link-cli', 'formal-ai': 'link-assistant/formal-ai', docker: 'docker/cli', 'library/rust': 'rust-lang/docker-rust' };
export async function dependencies() {
  const inventory = new Map();
  function add(name, version, path = null) {
    if (!inventory.has(name)) inventory.set(name, new Map());
    const versions = inventory.get(name);
    if (!versions.has(version) || path) versions.set(version, path);
  }
  const locks = execFileSync('git', ['ls-files', '-z', '*package-lock.json'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const file of locks) {
    const lock = JSON.parse(await readFile(file, 'utf8'));
    for (const entry of packages(lock)) add('npm:' + entry.name, entry.version, file === 'package-lock.json' ? entry.path : null);
  }
  for (const { kind, name, current } of await collectDependencyRecords()) {
    if (kind === 'npm' && inventory.has('npm:' + name) && /^[~^]/.test(current)) continue;
    add(kind + ':' + name, current);
  }
  return new Map([...inventory].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

async function source(id, versions) {
  const [kind, name] = id.split(':');
  if (kind !== 'npm') {
    const repo = external[name] || name.replace(/^ghcr.io\//, '');
    return validRepo(repo) ? repo : null;
  }
  for (const [version, path] of versions) {
    if (!path) continue;
    try {
      const pkg = JSON.parse(await readFile(path + '/package.json', 'utf8'));
      if (pkg.version === version && pkg.name === name && repository(pkg)) return repository(pkg);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const version = [...versions.keys()][0];
  if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(name) || !/^\d[\w.+-]*$/.test(version)) return null;
  const url = 'https://registry.npmjs.org/' + name.replace('/', '%2f') + '/' + version;
  const response = await globalThis.fetch(url, { signal: globalThis.AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw new Error('Package metadata unavailable for ' + name + ' (' + response.status + ')');
  const pkg = await response.json();
  if (pkg.name !== name || pkg.version !== version) throw new Error('Mismatched metadata for ' + name);
  return repository(pkg);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const inputs = await dependencies();
  const result = {};
  for (const [id, versions] of inputs) {
    try {
      result[id] = [await source(id, versions), ...Array.from(versions.keys()).sort()];
    } catch (error) {
      console.error(id, error.message);
      process.exitCode = 1;
      result[id] = [null, ...Array.from(versions.keys()).sort()];
    }
  }
  console.log(JSON.stringify(result, null, 2));
}
