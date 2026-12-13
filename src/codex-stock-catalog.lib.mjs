/** Attest native discovery separately from the pinned files on disk. */
import path from 'node:path';
import { CODEX_STOCK_SKILLS } from './codex-stock-skills.lib.mjs';

const releasesWithBundledSample = new Set(['codex-cli 0.177.3', 'codex-cli 0.177.4']);

const rejectDiscovery = () => {
  // Native entries can include private paths and parser excerpts. Keep the
  // diagnostic independent of all response values.
  throw new Error('Codex stock skill discovery is not pristine. Inspect native search paths and restore the pinned catalog before admission.');
};

export function assertCodexStockSkillDiscovery({ result, home, cwd, manifest = CODEX_STOCK_SKILLS }) {
  const entries = result?.data;
  if (!Array.isArray(entries) || entries.length !== 1) rejectDiscovery();
  const entry = entries[0];
  if (entry?.cwd !== cwd || !Array.isArray(entry.errors) || entry.errors.length !== 0 || !Array.isArray(entry.skills)) rejectDiscovery();
  // These stock releases install the bundled sample alongside active skills,
  // without publishing it through skills/list. Keep its files in the manifest.
  const bundledSample = releasesWithBundledSample.has(manifest.cliVersion) ? 'match-settings-to-the-task/SKILL.md' : null;
  const expected = new Map(
    Object.keys(manifest.files)
      .filter(file => file.endsWith('/SKILL.md') && file !== bundledSample)
      .map(file => [path.join(home, '.codex/skills/.system', file), path.posix.basename(path.posix.dirname(file))])
  );
  if (entry.skills.length !== expected.size) rejectDiscovery();
  for (const skill of entry.skills) {
    if (!skill || typeof skill.path !== 'string' || !expected.has(skill.path) || skill.name !== expected.get(skill.path) || skill.scope !== 'system' || skill.enabled !== true || skill.pluginId != null) rejectDiscovery();
    expected.delete(skill.path);
  }
  if (expected.size) rejectDiscovery();
}
