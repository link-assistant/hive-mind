import { excludeSkill, installSkill, isTracked, linkOrCopySkill } from '../prompts/skill-workspace.mjs';
import { ensureUseM } from '../runtime/modules/use-m-bootstrap.mjs';
/**
 * Playwright CLI Agent Skill deployment (issue #2190)
 *
 * By default a task talks to the browser through the Playwright MCP server the
 * image registers for both tools, and nothing else. Some agents work better
 * with the `playwright-cli` Agent Skill (a SKILL.md plus reference files that
 * teach the agent to drive the browser through a shell command), and some
 * operators want to run the skill *instead of* the MCP server to save the
 * per-turn tool-schema cost. Hence three modes:
 *
 *   default                              → MCP only
 *   --playwright-skill                   → MCP + skill
 *   --no-playwright-mcp --playwright-skill → skill only
 *
 * The skill is the one that ships with `@playwright/cli` (`playwright-cli
 * install --skills`). We do not run that installer inside the checkout: it
 * also initialises a workspace (`.playwright/`), tries to provision a browser,
 * and touches the home cache, none of which belongs in a pull request. Instead
 * the skill directory is located (see resolvePlaywrightSkillSource) and copied
 * into the workspace ourselves, following the handoff-skill layout: one real
 * directory under `.claude/skills/` for Claude Code, a relative symlink under
 * `.agents/skills/` for Codex, both listed in `.git/info/exclude` so they never
 * show up as changes.
 *
 * Nothing is ever written to the global `~/.claude` / `~/.codex` / `~/.agents`
 * folders: a skill is per task and disappears with the workspace. The global
 * configuration stays minimal (see lib/agents/config/audit.mjs).
 */

if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const fs = (await use('fs')).promises;
const path = (await use('path')).default;

const noopLog = async () => {};

export const PLAYWRIGHT_SKILL_NAME = 'playwright-cli';
export const PLAYWRIGHT_SKILL_PACKAGE = '@playwright/cli';
export const PLAYWRIGHT_SKILL_PRIMARY_DIR = path.join('.claude', 'skills', PLAYWRIGHT_SKILL_NAME);
export const PLAYWRIGHT_SKILL_LINKED_DIRS = Object.freeze([path.join('.agents', 'skills', PLAYWRIGHT_SKILL_NAME)]);
export const PLAYWRIGHT_SKILL_DIRS = Object.freeze([PLAYWRIGHT_SKILL_PRIMARY_DIR, ...PLAYWRIGHT_SKILL_LINKED_DIRS]);
const GIT_EXCLUDE_HEADER = '# hive-mind --playwright-skill: Playwright CLI Agent Skill (issue #2190)';

/**
 * Which Playwright surfaces a task gets, from the parsed CLI options.
 * @returns {{ mcp: boolean, skill: boolean, mode: 'mcp'|'mcp+skill'|'skill'|'none' }}
 */
export const resolvePlaywrightMode = (argv = {}) => {
  const mcp = argv.playwrightMcp !== false;
  const skill = argv.playwrightSkill === true;
  const mode = mcp && skill ? 'mcp+skill' : mcp ? 'mcp' : skill ? 'skill' : 'none';
  return { mcp, skill, mode };
};

/**
 * Where `@playwright/cli` keeps the skill, relative to the package root. The
 * same files are bundled a second time in the package's own `playwright-core`.
 */
export const PLAYWRIGHT_SKILL_PACKAGE_DIRS = Object.freeze([path.join('skills', PLAYWRIGHT_SKILL_NAME), path.join('node_modules', 'playwright-core', 'lib', 'tools', 'skills', PLAYWRIGHT_SKILL_NAME)]);

/**
 * The skill directories a global npm root would hold, most direct first.
 */
export const playwrightSkillDirsUnderNpmRoot = root => PLAYWRIGHT_SKILL_PACKAGE_DIRS.map(rel => path.join(root, PLAYWRIGHT_SKILL_PACKAGE, rel));

/**
 * Extract the skill directory from `playwright-cli --help` output, which
 * prints a line such as `Agent skill: /path/to/playwright-cli/SKILL.md`. The
 * path may be relative to the working directory the CLI ran in.
 *
 * playwright-core only prints that line when it believes an agent is reading
 * (the CLAUDECODE or COPILOT_CLI environment variable is set), so the probes
 * below set CLAUDECODE=1 for the one call. A plain `playwright-cli --help` in
 * a Docker build or a cron job has no such line — which is exactly how the
 * first image build of this feature failed.
 */
export const parsePlaywrightSkillPathFromHelp = (output, cwd = process.cwd()) => {
  const match = /^\s*Agent skill:\s*(.+?)\s*$/m.exec(String(output || ''));
  if (!match) return null;
  const skillFile = path.resolve(cwd, match[1]);
  return path.dirname(skillFile);
};

const dirHasSkill = async dir => {
  try {
    return (await fs.lstat(path.join(dir, 'SKILL.md'))).isFile();
  } catch {
    return false;
  }
};

/**
 * Locate the skill directory bundled with `@playwright/cli`.
 *
 * Order: the package under the global npm root (a plain path check, offline,
 * and what the image build verifies), then the hint the globally installed
 * `playwright-cli --help` prints for agents, then the same hint from
 * `npx -y @playwright/cli@latest` (downloads on first use). The result is
 * cached per process. Returns null when nothing is available.
 */
let cachedSource;
export const resolvePlaywrightSkillSource = async ({ $, log = noopLog, cwd = process.cwd(), force = false } = {}) => {
  if (cachedSource && !force && (await dirHasSkill(cachedSource))) return cachedSource;
  cachedSource = null;
  if (!$) return null;
  const quiet = (...args) => $({ mirror: false, capture: true, signal: AbortSignal.timeout(30_000) })(...args);
  const stdoutOf = result => result?.stdout?.toString() || '';
  const probes = [
    { label: 'npm root -g', run: () => quiet`npm root -g 2>/dev/null`, dirs: out => (out.trim() ? playwrightSkillDirsUnderNpmRoot(out.trim()) : []) },
    { label: 'playwright-cli --help', run: () => quiet`CLAUDECODE=1 playwright-cli --help 2>/dev/null`, dirs: out => [parsePlaywrightSkillPathFromHelp(out, cwd)] },
    { label: `npx ${PLAYWRIGHT_SKILL_PACKAGE}`, run: () => quiet`CLAUDECODE=1 npx -y ${PLAYWRIGHT_SKILL_PACKAGE}@latest --help 2>/dev/null`, dirs: out => [parsePlaywrightSkillPathFromHelp(out, cwd)] },
  ];
  for (const probe of probes) {
    try {
      const result = await probe.run();
      if (result?.code !== 0 || result.signal || result.error || result.killed || result.timedOut) continue;
      const candidates = probe.dirs(stdoutOf(result)).filter(Boolean);
      for (const dir of candidates) {
        if (await dirHasSkill(dir)) {
          await log(`   Playwright skill: found via ${probe.label} at ${dir}`, { verbose: true });
          cachedSource = dir;
          return dir;
        }
      }
      await log(`   Playwright skill: ${probe.label} did not yield a skill directory`, { verbose: true });
    } catch (error) {
      await log(`   Playwright skill: probe ${probe.label} failed: ${error.message}`, { verbose: true });
    }
  }
  return null;
};

/**
 * Deploy the Playwright CLI skill into the session working directory.
 *
 * @param {Object} params
 * @param {string} params.tempDir - The repo working directory.
 * @param {Object} params.argv - Parsed CLI args (uses argv.playwrightSkill / argv.playwrightMcp).
 * @param {Function} [params.log]
 * @param {Function} [params.$] - Command runner; needed to locate the CLI and for git checks.
 * @param {string} [params.sourceDir] - Skill directory override (tests).
 * @returns {Promise<{deployed: boolean, reason?: string, mode: string, paths: string[], shared: boolean, source: string|null}>}
 */
export const deployPlaywrightSkill = async ({ tempDir, argv, log = noopLog, $ = null, sourceDir = null } = {}) => {
  const { mode, skill } = resolvePlaywrightMode(argv);
  if (!skill) return { deployed: false, reason: 'disabled', mode, paths: [], shared: false, source: null };
  if (!tempDir) return { deployed: false, reason: 'no-temp-dir', mode, paths: [], shared: false, source: null };

  const source = sourceDir || (await resolvePlaywrightSkillSource({ $, log }));
  if (!source || !(await dirHasSkill(source))) {
    await log(`⚠️  --playwright-skill: the ${PLAYWRIGHT_SKILL_NAME} skill could not be located. Install it with: npm install -g ${PLAYWRIGHT_SKILL_PACKAGE}@latest`);
    return { deployed: false, reason: 'skill-not-found', mode, paths: [], shared: false, source: null };
  }

  const written = [];
  let allShared = true;
  const primaryAbsDir = path.join(tempDir, PLAYWRIGHT_SKILL_PRIMARY_DIR);
  const tracked = await isTracked({ $, tempDir, relPath: path.join(PLAYWRIGHT_SKILL_PRIMARY_DIR, 'SKILL.md') });
  if (tracked === null) {
    return { deployed: false, reason: 'tracked-or-unverified', paths: [], shared: false, mode, source };
  }
  try {
    await excludeSkill({ $, tempDir, dirs: PLAYWRIGHT_SKILL_DIRS, header: GIT_EXCLUDE_HEADER });
    if (tracked) {
      await log(`   Playwright skill: ${PLAYWRIGHT_SKILL_PRIMARY_DIR} is tracked by the repo; leaving it untouched`, { verbose: true });
    } else {
      await installSkill({ tempDir, relDir: PLAYWRIGHT_SKILL_PRIMARY_DIR, sourceDir: source });
      written.push(PLAYWRIGHT_SKILL_PRIMARY_DIR);
    }
  } catch (error) {
    await log(`   Playwright skill: failed to deploy ${PLAYWRIGHT_SKILL_PRIMARY_DIR}: ${error.message}`, { verbose: true });
    return { deployed: false, reason: 'write-failed', mode, paths: [], shared: false, source };
  }
  for (const relLinkDir of PLAYWRIGHT_SKILL_LINKED_DIRS) {
    if ((await isTracked({ $, tempDir, relPath: path.join(relLinkDir, 'SKILL.md') })) !== false) {
      await log(`   Playwright skill: ${relLinkDir} is tracked by the repo; leaving it untouched`, { verbose: true });
      allShared = false;
      continue;
    }
    try {
      const how = await linkOrCopySkill({ tempDir, relLinkDir, primaryAbsDir, sourceDir: source });
      if (how !== 'symlink') allShared = false;
      written.push(relLinkDir);
    } catch (error) {
      allShared = false;
      await log(`   Playwright skill: failed to link ${relLinkDir}: ${error.message}`, { verbose: true });
    }
  }
  if (written.length > 0) {
    await log(`🎭 Playwright skill deployed (${mode}): ${written.join(', ')}`, { verbose: true });
  }
  return { deployed: written.length > 0, mode, paths: written, shared: allShared, source };
};

export default {
  PLAYWRIGHT_SKILL_NAME,
  PLAYWRIGHT_SKILL_PACKAGE,
  PLAYWRIGHT_SKILL_PRIMARY_DIR,
  PLAYWRIGHT_SKILL_LINKED_DIRS,
  PLAYWRIGHT_SKILL_DIRS,
  PLAYWRIGHT_SKILL_PACKAGE_DIRS,
  playwrightSkillDirsUnderNpmRoot,
  resolvePlaywrightMode,
  parsePlaywrightSkillPathFromHelp,
  resolvePlaywrightSkillSource,
  deployPlaywrightSkill,
};
