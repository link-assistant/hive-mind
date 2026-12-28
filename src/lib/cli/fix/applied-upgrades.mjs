// Compare the branch around a whole dependency pass, including its early
// Dependabot merges. An available registry version is not an applied upgrade.
import { getProviderForUrl } from '../../git-hosting/index.mjs';
import { collectDependencies, parseUnifiedDiff, parseVersion } from '../../github/fix/dependabot-superseded.mjs';
import { commandOutput, runCommand } from '../../github/fix/github.mjs';
import { DEPENDENCY_ECOSYSTEMS, matchesEcosystem } from './update-dependencies.mjs';

function pins(lines, path) {
  // Also handle compact JSON dependency maps in workspaces.
  if (path.endsWith('.json')) lines = lines.flatMap(line => line.match(/"[^"]+"\s*:\s*"[^"]+"/g) || []);
  return collectDependencies(lines.join('\n'), path);
}

export function findUpgrades(diff) {
  const upgrades = new Set();
  for (const { path, added, removed } of parseUnifiedDiff(diff)) {
    if (!DEPENDENCY_ECOSYSTEMS.some(ecosystem => matchesEcosystem(ecosystem, path))) continue;
    const previous = pins(removed, path);
    for (const [name, requirement] of pins(added, path)) {
      const from = previous.get(name)?.lower;
      const to = requirement.lower;
      if (!from || !to) continue;
      const [major, minor = 0] = parseVersion(from).numbers;
      const [nextMajor, nextMinor = 0] = parseVersion(to).numbers;
      if (nextMajor > major || (nextMajor === major && nextMinor > minor)) upgrades.add(`${name} ${from} → ${to}`);
    }
  }
  return [...upgrades];
}

async function readDiff(repository, before, after, run, provider) {
  if (provider.gl) {
    const result = await provider.client.request(`${provider.path(repository)}/repository/compare?from=${before}&to=${after}`);
    if (result.compare_timeout || result.diffs.some(file => file.collapsed || file.too_large)) throw new Error('Incomplete GitLab dependency comparison');
    return result.diffs.map(file => `diff --git a/${file.old_path} b/${file.new_path}\n${file.diff}`).join('\n');
  }
  if (provider.bb) return provider.client.request(`${provider.path(repository)}/diff/${after}..${before}`, { raw: true });

  const diff = await commandOutput(run, 'gh', ['api', `repos/${repository.fullName}/compare/${before}...${after}`, '-H', 'Accept: application/vnd.github.diff']);
  // The REST fallback for installations without gh returns JSON.
  if (!diff.startsWith('{')) return diff;
  const { files } = JSON.parse(diff);
  if (files.length >= 300) throw new Error('GitHub dependency comparison may be truncated');
  return files.map(file => `diff --git a/${file.filename} b/${file.filename}\n${file.patch || ''}`).join('\n');
}

export async function appliedUpgrades(repository, before, after, run = runCommand, provider = getProviderForUrl(repository.url)) {
  if (before === after) return [];
  return findUpgrades(await readDiff(repository, before, after, run, provider));
}
