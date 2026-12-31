import { excludeSkill, installSkill, isTracked, linkOrCopySkill } from './skill-workspace.mjs';
import { ensureUseM } from '../runtime/modules/use-m-bootstrap.mjs';
/**
 * HANDOFF.md Agent Skill deployment (issue #1877)
 *
 * Writes the canonical handoff `SKILL.md` (built by lib/prompts/handoff.mjs)
 * into the session working directory so the AI tool loads it natively as an
 * Agent Skill, instead of relying on an injected prompt.
 *
 * Both supported tools read the Agent Skills standard, but from different
 * hardcoded project directories (neither tool exposes a setting or env var to
 * point at a custom/shared folder):
 *   - Claude Code:  .claude/skills/<name>/SKILL.md
 *   - Codex:        .agents/skills/<name>/SKILL.md
 *
 * To answer "can both CLIs use the SAME folder?": there is no native shared
 * location, so we make one ourselves. The SKILL.md is written exactly ONCE into
 * a single real directory (the Claude path, `.claude/skills/handoff/`), and the
 * Codex path (`.agents/skills/handoff`) is a relative **symlink** pointing at
 * that one real directory. Both tools therefore read byte-for-byte the same
 * file from a single source of truth on disk — not two copies that could drift.
 * If the filesystem cannot create a symlink (e.g. Windows without privilege),
 * we fall back to writing a real second copy so the feature still works.
 *
 * The deployed skill is tool configuration, not project state, so it is:
 *   - re-deployed every session by hive-mind (each session clones fresh), and
 *   - excluded from git via `.git/info/exclude` (a local, never-committed
 *     ignore) so it never pollutes the pull request or the "uncommitted
 *     changes" checks. Only the HANDOFF.md the tool produces is committed.
 */

// Fetch use-m if not available.
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const path = (await use('path')).default;

import { buildHandoffSkillFile, HANDOFF_SKILL_NAME } from './handoff.mjs';

const noopLog = async () => {};

const SKILL_FILE = 'SKILL.md';

/**
 * The single real skill directory the SKILL.md is written into. Claude Code
 * reads it directly; Codex reaches the same files through a symlink (below).
 * @type {string}
 */
export const HANDOFF_PRIMARY_SKILL_DIR = path.join('.claude', 'skills', HANDOFF_SKILL_NAME);

/**
 * Additional skill directories that should resolve to the same SKILL.md. Each
 * is created as a symlink to HANDOFF_PRIMARY_SKILL_DIR (one source of truth),
 * falling back to a real copy only if symlinking is unsupported.
 * @type {string[]}
 */
export const HANDOFF_LINKED_SKILL_DIRS = Object.freeze([
  path.join('.agents', 'skills', HANDOFF_SKILL_NAME), // Codex
]);

/**
 * All skill directories the deployment touches (primary + links). Kept for the
 * git-exclude bookkeeping and for callers/tests that enumerate every location.
 * @type {string[]}
 */
export const HANDOFF_SKILL_DIRS = Object.freeze([HANDOFF_PRIMARY_SKILL_DIR, ...HANDOFF_LINKED_SKILL_DIRS]);

/**
 * Deploy the handoff SKILL.md into the session working directory.
 *
 * @param {Object} params
 * @param {string} params.tempDir - The repo working directory.
 * @param {Object} params.argv - Parsed CLI args (uses argv.useHandoff).
 * @param {Function} [params.log] - Logger.
 * @param {Function} [params.$] - Command runner (for git checks); optional.
 * @returns {Promise<{deployed: boolean, reason?: string, paths: string[], shared: boolean}>}
 */
export const deployHandoffSkill = async ({ tempDir, argv, log = noopLog, $ = null } = {}) => {
  if (!argv || !argv.useHandoff) {
    return { deployed: false, reason: 'disabled', paths: [], shared: false };
  }
  if (!tempDir) {
    return { deployed: false, reason: 'no-temp-dir', paths: [], shared: false };
  }

  const content = buildHandoffSkillFile();
  const written = [];
  let allShared = true;

  // 1. Write the single real SKILL.md (unless the repo tracks it itself).
  const primaryRelFile = path.join(HANDOFF_PRIMARY_SKILL_DIR, SKILL_FILE);
  let primaryAbsDir = path.join(tempDir, HANDOFF_PRIMARY_SKILL_DIR);
  const tracked = await isTracked({ $, tempDir, relPath: primaryRelFile });
  if (tracked === null) {
    return { deployed: false, reason: 'tracked-or-unverified', paths: [], shared: false };
  }
  try {
    await excludeSkill({ $, tempDir, dirs: HANDOFF_SKILL_DIRS, header: '# hive-mind --use-handoff: experimental HANDOFF.md Agent Skill (issue #1877)' });
    if (tracked) {
      await log(`   Handoff skill: ${primaryRelFile} is tracked by the repo; leaving it untouched`, { verbose: true });
    } else {
      primaryAbsDir = await installSkill({ tempDir, relDir: HANDOFF_PRIMARY_SKILL_DIR, content });
      written.push(primaryRelFile);
    }
  } catch (error) {
    await log(`   Handoff skill: failed to deploy ${primaryRelFile}: ${error.message}`, { verbose: true });
    return { deployed: false, reason: 'write-failed', paths: [], shared: false };
  }

  // 2. Point every other tool's skill dir at that same real directory.
  for (const relLinkDir of HANDOFF_LINKED_SKILL_DIRS) {
    const relFile = path.join(relLinkDir, SKILL_FILE);
    if ((await isTracked({ $, tempDir, relPath: relFile })) !== false) {
      await log(`   Handoff skill: ${relFile} is tracked by the repo; leaving it untouched`, { verbose: true });
      allShared = false;
      continue;
    }
    try {
      const mode = await linkOrCopySkill({ tempDir, relLinkDir, primaryAbsDir, content });
      if (mode !== 'symlink') allShared = false;
      written.push(relFile);
    } catch (error) {
      allShared = false;
      await log(`   Handoff skill: failed to link ${relFile}: ${error.message}`, { verbose: true });
    }
  }

  if (written.length > 0) {
    const how = allShared ? 'one shared folder via symlink' : 'copied (symlink unsupported)';
    await log(`   Handoff skill deployed (--use-handoff, ${how}): ${written.join(', ')}`, { verbose: true });
  }

  return { deployed: written.length > 0, paths: written, shared: allShared };
};

export default {
  HANDOFF_PRIMARY_SKILL_DIR,
  HANDOFF_LINKED_SKILL_DIRS,
  HANDOFF_SKILL_DIRS,
  deployHandoffSkill,
};
