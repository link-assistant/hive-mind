#!/usr/bin/env node

/**
 * Issue #2119: keep AI tools' own scratch state out of the solver's workspace
 * bookkeeping.
 *
 * AI tools drop working files into the directory they are run in. Formal AI
 * writes `.formal-ai/` (a `general-change-plan.lino` plan file and friends);
 * Playwright MCP writes `.playwright-mcp/` (issue #1124). Neither belongs to the
 * user's change, but `git status --porcelain` reports them all the same, so the
 * solver read them as "the AI left uncommitted changes" and restarted the tool -
 * every iteration, forever, because restarting recreates the same scratch dir:
 *
 *     🔍 Checking for uncommitted changes...
 *     ?? .formal-ai/
 *     📝 Found uncommitted changes
 *     🔄 AUTO-RESTART: Restarting Agent to handle uncommitted changes...
 *
 * (docs/case-studies/issue-2119/data/logs/agent-scala-solution-draft.log:5425)
 *
 * The same state also reached `git add -A` on the auto-commit paths, which would
 * have published a tool's private scratch files in the user's pull request.
 *
 * The shared agent and restart checks filter scratch state. The paths are
 * written to `.git/info/exclude`, which makes git itself stop reporting them:
 * every status check, every `git add -A` and every diff agrees, without touching
 * the repository's own `.gitignore` (that would show up in the pull request).
 */

import fs from 'fs/promises';
import { completeGitOutput, gitOutput } from '../git/verified-output.mjs';
import path from 'path';

/**
 * Scratch paths AI tools create inside the workspace they are run in.
 *
 * Keep this list to directories a tool owns entirely. Anything a user might
 * legitimately want committed must not be here.
 */
export const AI_TOOL_SCRATCH_PATHS = [
  { path: '.claude/worktrees/', tool: 'claude' },
  { path: '.formal-ai/', tool: 'formal-ai' },
  // Formal AI writes `answer_*.lino` derivations under the directory its server
  // runs in, whatever FORMAL_AI_CACHE_DIR says (link-assistant/formal-ai#1208).
  // They restarted the model over "uncommitted changes" five times per draft
  // and were preserved on recovery branches as if they were the user's work.
  // Unlike the dot directories, this is an ordinary path a repository may
  // track, so only untracked files there are tool state: a change to a tracked
  // file, or a commit of one, is the user's work.
  { path: 'data/cache/derivations/', tool: 'formal-ai', untrackedOnly: true },
  { path: '.playwright-mcp/', tool: 'playwright-mcp' },
];

const EXCLUDE_HEADER = '# hive-mind: AI tool scratch directories (issue #2119)';

/**
 * Does this `git status --porcelain` line describe only AI tool scratch state?
 *
 * @param {string} statusLine - e.g. `?? .formal-ai/`
 * @returns {boolean}
 */
export const isAiToolScratchPath = statusLine => {
  if (typeof statusLine !== 'string') return false;
  // Porcelain v1: two status characters, a space, then the path.
  const untracked = statusLine.startsWith('??') || statusLine.startsWith('!!');
  return isAiToolScratchFile(statusLine.slice(3), { tracked: !untracked });
};

/**
 * Is this repository-relative path (e.g. from `git ls-files --others`) inside
 * an AI tool scratch directory?
 *
 * @param {string} filePath - e.g. `data/cache/derivations/answer_1.lino`
 * @param {{tracked?: boolean}} [options] - the path is tracked (a modified
 *   status entry or a committed file), so `untrackedOnly` paths do not match
 * @returns {boolean}
 */
export const isAiToolScratchFile = (filePath, { tracked = false } = {}) => {
  const normalized = String(filePath || '')
    .trim()
    .replace(/^"|"$/g, '');
  if (!normalized) return false;
  return AI_TOOL_SCRATCH_PATHS.some(({ path: scratchPath, untrackedOnly }) => {
    if (tracked && untrackedOnly) return false;
    const withoutSlash = scratchPath.replace(/\/$/, '');
    return normalized === withoutSlash || normalized.startsWith(`${withoutSlash}/`);
  });
};

/** Where solve commits its development log (lib/github/logs/development-log.mjs). */
export const DEVELOPMENT_LOG_PATH = 'dev/log/';

/**
 * Issue #3330: is this committed file solver bookkeeping rather than work - the
 * development log or AI tool scratch? One predicate for both questions: "did
 * this run change anything?" (lib/github/comments/session-changes.mjs) and "does this pull
 * request contain a change?" (lib/github/pulls/pull-request-changes.mjs). A committed file
 * is tracked, so `data/cache/derivations/` (a path a repository may track) is
 * work here.
 *
 * @param {string} filePath - repository-relative path
 * @returns {boolean}
 */
export const isSolverBookkeepingFile = filePath => {
  const normalized = String(filePath || '')
    .trim()
    .replace(/^"|"$/g, '');
  return normalized.startsWith(DEVELOPMENT_LOG_PATH) || isAiToolScratchFile(normalized, { tracked: true });
};

/**
 * Drop AI tool scratch entries from `git status --porcelain` output.
 *
 * A fallback for workspaces set up before `ensureAiToolScratchIgnored` ran (an
 * existing clone, a resumed run), so a stale scratch directory cannot restart
 * the restart loop.
 *
 * @param {string} statusOutput - raw `git status --porcelain` output
 * @returns {string} the same output without scratch-only lines
 */
export const filterAiToolScratchFromStatus = statusOutput => {
  if (!statusOutput) return '';
  return statusOutput
    .split('\n')
    .filter(line => line.trim() && !isAiToolScratchPath(line))
    .join('\n');
};

/**
 * Teach a cloned workspace to ignore AI tool scratch directories.
 *
 * Writes to `.git/info/exclude` rather than `.gitignore`: the exclude file is
 * local to the clone, is never staged, and therefore never appears in the pull
 * request. Idempotent - re-running leaves the file unchanged.
 *
 * @param {string} tempDir - the cloned workspace
 * @param {(msg: string, opts?: object) => Promise<void>} [log]
 * @returns {Promise<{applied: boolean, reason?: string, added?: string[]}>}
 */
export const ensureAiToolScratchIgnored = async (tempDir, log = null) => {
  const excludePath = path.join(tempDir, '.git', 'info', 'exclude');
  const report = async msg => {
    if (log) await log(msg, { verbose: true });
  };

  try {
    const metadata = await fs.lstat(path.join(tempDir, '.git'));
    if (!metadata.isDirectory()) return { applied: false, reason: 'external_git_dir' };
    const info = await fs.lstat(path.dirname(excludePath));
    if (!info.isDirectory()) return { applied: false, reason: 'invalid_info' };
    const target = await fs.lstat(excludePath);
    if (!target.isFile() || target.nlink !== 1 || target.size > 1024 * 1024) return { applied: false, reason: 'invalid_exclude' };
  } catch (error) {
    if (error.code !== 'ENOENT') return { applied: false, reason: 'unreadable' };
  }
  let existing = '';
  try {
    existing = await fs.readFile(excludePath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      await report(`⚠️  Could not read ${excludePath}: ${error.message}`);
      return { applied: false, reason: 'unreadable' };
    }
    // A worktree or a fresh clone may not have the file yet; creating it is fine.
  }

  const existingLines = new Set(
    existing
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
  );
  const missing = AI_TOOL_SCRATCH_PATHS.map(entry => entry.path).filter(scratchPath => !existingLines.has(scratchPath));

  if (missing.length === 0) {
    return { applied: true, reason: 'already_present', added: [] };
  }

  const separator = existing && !existing.endsWith('\n') ? '\n' : '';
  const block = existingLines.has(EXCLUDE_HEADER) ? `${missing.join('\n')}\n` : `${EXCLUDE_HEADER}\n${missing.join('\n')}\n`;

  try {
    await fs.mkdir(path.dirname(excludePath), { recursive: true });
    await fs.appendFile(excludePath, `${separator}${block}`, { encoding: 'utf8', flag: fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW });
  } catch (error) {
    await report(`⚠️  Could not update ${excludePath}: ${error.message}`);
    return { applied: false, reason: 'unwritable' };
  }

  await report(`🧹 Ignoring AI tool scratch directories in this workspace: ${missing.join(', ')}`);
  return { applied: true, added: missing };
};

export default {
  AI_TOOL_SCRATCH_PATHS,
  DEVELOPMENT_LOG_PATH,
  isSolverBookkeepingFile,
  ensureAiToolScratchIgnored,
  filterAiToolScratchFromStatus,
  isAiToolScratchFile,
  isAiToolScratchPath,
};

// Read the staged metadata, including a newly added .gitmodules. A nested
// checkout without a declaration cannot be cloned from the parent commit.
export async function stageAgentChanges({ $, tempDir, log }) {
  const git = $({ cwd: tempDir, mirror: false, captureLimit: 8 * 1024 * 1024, signal: AbortSignal.timeout(60000) });
  // A linked worktree has a .git file and cannot use the clone-local
  // exclude writer. Always exclude scratch by pathspec too, including when
  // a repository ignore rule explicitly re-includes a tool directory.
  // Use a character class at the root. Git rejects an ignored literal prefix even in a negative pathspec.
  const exclusions = AI_TOOL_SCRATCH_PATHS.map(entry => ':(top,exclude,glob)' + entry.path.replace(/^./u, letter => '[' + letter + ']') + '**');
  const tracked = await git`git add -u`;
  gitOutput(tracked, 'stage tracked changes');
  const added = await git`git add -A -- . ${exclusions}`;
  if (added.code !== 0) return added;
  gitOutput(added, 'stage changes');
  const diff = await git`git diff --cached --raw --no-renames -z`;
  if (diff.code !== 0) return diff;
  const fields = gitOutput(diff, 'staged paths').split('\0');
  if (fields.at(-1) !== '' || fields.length % 2 !== 1) throw new Error('Incomplete staged paths');
  let modules;
  for (let i = 0; i < fields.length - 1; i += 2) {
    const path = fields[i + 1];
    const link = /^:\d+ 160000 /.test(fields[i]);
    const scratch = isAiToolScratchFile(path, { tracked: true });
    if (!link && !scratch) continue;
    if (link && !scratch) {
      if (!modules) {
        const config = await git`git config --blob :.gitmodules -z --get-regexp ${'^submodule[.].*[.]path$'}`;
        if (!completeGitOutput(config)) {
          // No path is declared when the blob is absent or has no matching key.
          if (config.code !== 1 || config.stdout?.toString()) throw new Error('Cannot verify staged submodules');
        }
        modules = new Set(
          (config.stdout?.toString() || '')
            .split('\0')
            .filter(Boolean)
            .map(entry => entry.slice(entry.indexOf('\n') + 1))
        );
      }
      if (modules.has(path)) continue;
    }
    const result = await git`git --literal-pathspecs reset -q HEAD -- ${path}`;
    if (result.code !== 0) return result;
    gitOutput(result, 'unstage path');
    await log('Unstaged ' + (scratch ? 'AI tool state' : 'undeclared gitlink') + ' ' + path);
  }
  return added;
}
