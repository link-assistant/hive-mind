#!/usr/bin/env node
import { parseCloudUrl } from '../git-hosting/hosts.mjs';

/**
 * Issue #1927 (review follow-up): resume planning for killed `/solve` sessions.
 *
 * When a detached `/solve` session is OOM/SIGKILL-ed, the surviving parent
 * (the Telegram bot, or `/hive`) can relaunch the work with the AI tool's
 * `--resume <sessionId>` flow instead of starting from scratch. Two facts make
 * that safe and correct, and this module encodes both so every call site agrees:
 *
 *   1. **Use the LAST session id.** A single `/solve` run can spin up *many*
 *      tool sessions — auto-continue across usage-limit resets, uncommitted-
 *      changes restarts (`solve.watch`), and manual `--resume` chains. Every one
 *      prints a `Session ID:` marker to the captured log in chronological order.
 *      The most advanced context lives in the *last* of these, so resuming must
 *      pick the last id — never the first. {@link selectLastSessionId} and
 *      {@link readLastSessionIdFromLog} enforce that rule.
 *
 *   2. **Never storm.** Auto-resuming a killed session must be bounded so a job
 *      that reliably OOMs cannot spawn an infinite relaunch loop (which would be
 *      worse than the silent hang #1927 set out to fix). {@link planKilledSessionResume}
 *      caps the number of automatic resumes per session (default 1) and only ever
 *      acts on a session that actually *can* be resumed.
 *
 * The module is pure and dependency-free apart from an injectable `fs`, so it is
 * trivially unit-testable and importable from the bot, the monitor, or `/hive`
 * without pulling in heavy transitive dependencies.
 */

import { partitionFixArgs, buildSolveArgs, FIX_MODE_ALL } from '../cli/fix/args.mjs';
import { matchesTaskLink, taskLink } from './task-target.mjs';
import fs from 'node:fs';
import path from 'node:path';

// A tool session id printed to the log. Claude/codex/gemini all emit a
// `Session ID: <id>` marker (sometimes prefixed with 📌 and/or wrapped in
// backticks for Markdown). We capture the first non-space, non-backtick token
// after the label, which covers UUIDs and the slug-style ids other tools use.
const SESSION_ID_MARKER_RE = /Session ID:\s*`?([^\s`]+)`?/gi;

// Canonical UUID v4-ish shape used by Claude Code session ids and by the
// `<sessionId>.log` files start-command writes. Used to validate directory
// scans so unrelated `*.log` files are never mistaken for a session.
const SESSION_LOG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LOG_SCAN_CHUNK_BYTES = 262144;
const LOG_SCAN_OVERLAP_BYTES = 1024;

// Issue #2134: the marker scan runs over a log that can contain *anything* the
// run printed — including Hive Mind's own source code. `solve` prints its id
// with `` console.log(`📌 Session ID: ${sessionId}`) ``, so a run that `cat`-ed
// that source made the literal string `${sessionId}` the "last session id" and
// the bot offered `--resume "${sessionId}"` to the user. Tool session ids are
// opaque tokens (UUIDs for claude/codex, slugs elsewhere): a shape check plus a
// small vocabulary of placeholder words rejects that whole class of false hit
// without narrowing the ids that are legitimately accepted today.
const SESSION_ID_SHAPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{6,199}$/;
const SESSION_ID_PLACEHOLDERS = new Set(['unknown', 'n/a', 'na', 'none', 'null', 'undefined', 'sessionid', 'session_id', 'session-id', 'id']);

/**
 * Whether a token captured after a `Session ID:` label can be a real tool
 * session id (issue #2134).
 *
 * @param {*} id - Captured token.
 * @returns {boolean} True when the token has a plausible session-id shape.
 */
export function isPlausibleSessionId(id) {
  if (!id || typeof id !== 'string') return false;
  if (SESSION_ID_PLACEHOLDERS.has(id.toLowerCase())) return false;
  return SESSION_ID_SHAPE_RE.test(id);
}

/**
 * Extract every tool session id printed to a log, in the order they appear.
 *
 * Consecutive duplicates are collapsed (a single tool run prints its id more
 * than once — startup, completion, verbose footer — and that is one session,
 * not three) while still preserving order across genuinely different sessions.
 *
 * @param {string} text - Log text
 * @returns {string[]} Ordered session ids (possibly empty)
 */
export function extractSessionIds(text) {
  if (!text || typeof text !== 'string') return [];
  const ids = [];
  let match;
  SESSION_ID_MARKER_RE.lastIndex = 0;
  while ((match = SESSION_ID_MARKER_RE.exec(text)) !== null) {
    const id = match[1];
    // Skip obvious non-ids that can follow the label in prose/log output, and
    // template placeholders such as `${sessionId}` printed by quoted source
    // code (issue #2134).
    if (!isPlausibleSessionId(id)) continue;
    if (ids[ids.length - 1] !== id) ids.push(id);
  }
  return ids;
}

/**
 * The session id to resume from a log: the LAST one printed (requirement:
 * "when we have multiple sessions in a single /solve call we use last of them").
 *
 * @param {string} text - Log text
 * @returns {string|null}
 */
export function selectLastSessionId(text) {
  const ids = extractSessionIds(text);
  return ids.length > 0 ? ids[ids.length - 1] : null;
}

/**
 * Read the LAST tool session id from a `/solve` execution log. The file is
 * scanned backwards in bounded chunks: this normally stops after the tail
 * chunk, while still finding a valid marker that precedes a long tool trace.
 * Adjacent chunks overlap so a marker split at a chunk boundary is not lost.
 * A missing/unreadable log yields `null` unless the caller needs to distinguish a failed read.
 *
 * @param {string} logPath
 * @param {Object} [options]
 * @param {Object} [options.fsImpl=fs] - Injectable fs (for tests)
 * @param {boolean} [options.throwOnReadError=false] Preserve read errors for cache owners.
 * @param {number} [options.tailBytes=262144] - Bytes per backwards scan chunk
 * @param {boolean} [options.verbose]
 * @returns {Promise<string|null>}
 */
export async function readLastSessionIdFromLog(logPath, options = {}) {
  const { fsImpl = fs, tailBytes = DEFAULT_LOG_SCAN_CHUNK_BYTES, verbose = false } = options;
  if (!logPath) return null;
  try {
    const chunkBytes = Number.isFinite(tailBytes) && tailBytes > 0 ? Math.floor(tailBytes) : DEFAULT_LOG_SCAN_CHUNK_BYTES;
    const handle = await fsImpl.promises.open(logPath, 'r');
    try {
      let end = (await handle.stat()).size;
      let laterPrefix = Buffer.alloc(0);
      let chunksScanned = 0;
      while (end > 0) {
        const start = Math.max(0, end - chunkBytes);
        const length = end - start;
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        const current = bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
        const scanBuffer = laterPrefix.length > 0 ? Buffer.concat([current, laterPrefix]) : current;
        const id = selectLastSessionId(scanBuffer.toString('utf8'));
        chunksScanned += 1;
        if (id) {
          if (verbose) {
            console.log(`[VERBOSE] session-resume: last tool session id in ${logPath} is ${id} (scanned ${chunksScanned} chunk${chunksScanned === 1 ? '' : 's'})`);
          }
          return id;
        }
        laterPrefix = current.subarray(0, Math.min(current.length, LOG_SCAN_OVERLAP_BYTES));
        end = start;
      }
      if (verbose) {
        console.log(`[VERBOSE] session-resume: no tool session id found in ${logPath} after scanning ${chunksScanned} chunk${chunksScanned === 1 ? '' : 's'}`);
      }
      return null;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (options.throwOnReadError) throw error;
    if (verbose) {
      console.log(`[VERBOSE] session-resume: could not read session id from ${logPath}: ${error.message}`);
    }
    return null;
  }
}

/**
 * Find the id of the most-recently-modified `<sessionId>.log` in a directory.
 *
 * This helper is safe only when `dir` is already known to contain logs for one
 * task. A shared start-command directory cannot attribute its newest UUID log
 * to a particular `/solve` run, so completion notifications must not use this
 * as a fallback. Never throws.
 *
 * @param {Object} options
 * @param {string} options.dir - Directory holding `<sessionId>.log` files
 * @param {Object} [options.fsImpl=fs] - Injectable fs (for tests)
 * @param {boolean} [options.verbose]
 * @returns {Promise<string|null>}
 */
export async function findLatestSessionLogId({ dir, fsImpl = fs, verbose = false } = {}) {
  if (!dir) return null;
  try {
    const entries = await fsImpl.promises.readdir(dir);
    let bestId = null;
    let bestMtime = -Infinity;
    for (const entry of entries) {
      if (!entry.endsWith('.log')) continue;
      const id = entry.slice(0, -'.log'.length);
      if (!SESSION_LOG_UUID_RE.test(id)) continue;
      let mtime;
      try {
        mtime = (await fsImpl.promises.stat(path.join(dir, entry))).mtimeMs;
      } catch {
        continue;
      }
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestId = id;
      }
    }
    if (verbose && bestId) {
      console.log(`[VERBOSE] session-resume: latest <sessionId>.log in ${dir} is ${bestId}`);
    }
    return bestId;
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] session-resume: could not scan ${dir} for session logs: ${error.message}`);
    }
    return null;
  }
}

export function quoteArg(value) {
  const str = String(value);
  // Quote only when needed; keep already-safe tokens (URLs, flags) readable.
  if (/^[A-Za-z0-9_./:@=-]+$/.test(str)) return str;
  return `"${str.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * Drop any pre-existing `--resume`/`-r <id>` pair from an args array so a fresh
 * resume id can be appended without conflict. Pure; returns a new array.
 *
 * @param {string[]} args
 * @returns {string[]}
 */
export function stripResumeFlag(args) {
  if (!Array.isArray(args)) return [];
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--resume' || a === '-r') {
      i += 1; // skip the value too
      continue;
    }
    if (typeof a === 'string' && (a.startsWith('--resume=') || a.startsWith('-r='))) continue;
    out.push(a);
  }
  return out;
}

const GITHUB_ITEM_URL = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/(issues|pull)\/(\d+)\/?(?:[?#].*)?$/i;

/**
 * Issue #4252: the pull request a killed `/solve <issue>` run already opened,
 * when it belongs to the same repository as the issue. Resuming with the issue
 * URL let auto-continue skip that young PR (it still had its `.gitkeep`
 * placeholder) and open a duplicate PR on a new branch, orphaning the work that
 * was auto-committed to the original PR branch.
 *
 * @param {string|null} targetUrl - The URL the run was started with
 * @param {string|null} pullRequestUrl - `sessionInfo.resolvedPullRequestUrl`
 * @returns {string|null} The pull request URL to resume, or null to keep `targetUrl`
 */
export function resumablePullRequestUrl(targetUrl, pullRequestUrl) {
  const cloud = parseCloudUrl(targetUrl);
  const review = parseCloudUrl(pullRequestUrl);
  if (cloud || review) {
    if (!cloud?.valid || !review?.valid || cloud.provider !== review.provider || cloud.type !== 'issue' || review.type !== 'pull') return null;
    return cloud.owner.toLowerCase() === review.owner.toLowerCase() && cloud.repo.toLowerCase() === review.repo.toLowerCase() ? review.canonical : null;
  }
  const target = typeof targetUrl === 'string' ? targetUrl.trim().match(GITHUB_ITEM_URL) : null;
  const pr = typeof pullRequestUrl === 'string' ? pullRequestUrl.trim().match(GITHUB_ITEM_URL) : null;
  if (!target || !pr || target[3].toLowerCase() !== 'issues' || pr[3].toLowerCase() !== 'pull') return null;
  if (target[1].toLowerCase() !== pr[1].toLowerCase() || target[2].toLowerCase() !== pr[2].toLowerCase()) return null;
  return `https://github.com/${pr[1]}/${pr[2]}/pull/${pr[4]}`;
}

/** Recover a single-mode coordinator only after it handed off to solve. */
export function fixSolveHandoff(info) {
  if (!Array.isArray(info.args)) return null;
  const parsed = partitionFixArgs(info.args);
  if (!parsed.repository || !parsed.mode || parsed.mode === FIX_MODE_ALL || parsed.errors.length || parsed.dryRun || !parsed.runSolve || parsed.help || parsed.version) return null;
  if (info.fixProgress?.phase && info.fixProgress.phase !== 'solving') return null;
  const issue = info.resolvedIssueUrl || info.fixProgress?.issueUrl || info.urlContext?.resolvedIssueUrl;
  const pull = info.resolvedPullRequestUrl || info.livePullRequest?.url;
  if (!issue && !pull) return null;
  for (const [url, type] of [
    [issue, 'issue'],
    [pull, 'pull'],
  ]) {
    if (url && (taskLink(url)?.type !== type || !matchesTaskLink(parsed.repository.url, { url }))) return null;
  }
  const url = pull || issue;
  return { ...info, command: 'solve', commandAlias: null, url, resolvedPullRequestUrl: pull, args: buildSolveArgs({ issueUrl: url, mode: parsed.mode, passthrough: parsed.passthrough }) };
}

/**
 * Build the command that resumes a killed `/solve` session with its LAST tool
 * session id. Only `/solve` sessions are resumable this way — `/hive` and other
 * commands return `null` (the caller surfaces nothing rather than a bogus
 * command). When the original args were persisted they are reused verbatim
 * (minus any stale `--resume`); otherwise a minimal `<url> [--tool]` command is
 * reconstructed from the persisted session info. When the run already opened a
 * pull request for the issue (`sessionInfo.resolvedPullRequestUrl`), the issue
 * URL is replaced by that pull request URL (issue #4252).
 *
 * @param {Object} options
 * @param {Object} options.sessionInfo - Persisted session info (command/url/tool/args/resolvedPullRequestUrl)
 * @param {string} options.lastSessionId - The session id to resume from
 * @param {string} [options.binary] - Override the invoked binary (default: the command)
 * @returns {{ binary: string, args: string[], display: string, chatDisplay: string }|null}
 */
export function buildResumeCommand({ sessionInfo = {}, lastSessionId = null, binary = null } = {}) {
  if (!lastSessionId) return null;
  const command = sessionInfo.command || 'solve';
  if (command === 'fix') {
    const solve = fixSolveHandoff(sessionInfo);
    return solve ? buildResumeCommand({ sessionInfo: solve, lastSessionId, binary: 'solve' }) : null;
  }
  if (command !== 'solve') return null;
  const url = sessionInfo.url || (Array.isArray(sessionInfo.args) ? sessionInfo.args[0] : null);
  if (!url) return null;

  const commandAlias = typeof sessionInfo.commandAlias === 'string' && /^[a-z0-9_-]+$/i.test(sessionInfo.commandAlias) ? sessionInfo.commandAlias : null;
  // Telegram aliases are chat syntax, never executable paths (#2630).
  const bin = binary || command;
  let args;
  if (Array.isArray(sessionInfo.args) && sessionInfo.args.length > 0) {
    args = stripResumeFlag(sessionInfo.args);
  } else {
    args = [url];
    if (sessionInfo.tool && sessionInfo.tool !== 'claude') args.push('--tool', sessionInfo.tool);
  }
  // Issue #4252: continue the pull request this run already opened instead of
  // starting over from the issue (which may open a duplicate pull request).
  const pullRequestUrl = resumablePullRequestUrl(url, sessionInfo.resolvedPullRequestUrl);
  if (pullRequestUrl) {
    const index = args.indexOf(url) !== -1 ? args.indexOf(url) : args.findIndex(arg => resumablePullRequestUrl(arg, pullRequestUrl));
    if (index !== -1) args = args.map((arg, i) => (i === index ? pullRequestUrl : arg));
  }
  args = [...args, '--resume', lastSessionId];
  const argDisplay = args.map(quoteArg).join(' ');
  return { binary: bin, args, display: `${quoteArg(bin)} ${argDisplay}`, chatDisplay: `${commandAlias ? `/${commandAlias}` : quoteArg(bin)} ${argDisplay}` };
}

/**
 * Decide whether — and how — a killed `/solve` session should be auto-resumed by
 * a surviving parent, bounding the number of automatic attempts so a reliably
 * crashing job can never storm.
 *
 * @param {Object} options
 * @param {Object} options.sessionInfo - Persisted session info
 * @param {string|null} [options.lastSessionId] - LAST tool session id (from the log)
 * @param {number} [options.attempts=0] - Resume attempts already made for this session
 * @param {number} [options.maxAttempts=1] - Hard cap on automatic resumes
 * @returns {{ resumable: boolean, reason: string, command: object|null, attempt: number }}
 */
export function planKilledSessionResume({ sessionInfo = {}, lastSessionId = null, attempts = 0, maxAttempts = 1 } = {}) {
  if (!lastSessionId) {
    return { resumable: false, reason: 'no-session-id', command: null, attempt: attempts };
  }
  const command = buildResumeCommand({ sessionInfo, lastSessionId });
  if (!command) {
    return { resumable: false, reason: sessionInfo.command === 'fix' ? 'fix-handoff-unverified' : 'not-resumable', command: null, attempt: attempts };
  }
  if (attempts >= maxAttempts) {
    return { resumable: false, reason: 'max-attempts-reached', command, attempt: attempts };
  }
  return { resumable: true, reason: 'ready', command, attempt: attempts + 1 };
}

/**
 * Markdown section surfaced under a killed-session completion message so an
 * operator (or an automation) can resume the work with one copy-paste. Purely
 * additive — returns `''` when there is nothing to resume.
 *
 * @param {Object} options
 * @param {string|null} options.lastSessionId
 * @param {{ display: string, chatDisplay?: string }|null} options.command
 * @returns {string}
 */
export function formatResumeSection({ lastSessionId = null, command = null } = {}) {
  if (!lastSessionId || !command) return '';
  return `♻️ *Resume from last session* \`${lastSessionId}\`:\n\`\`\`\n${command.chatDisplay || command.display}\n\`\`\``;
}
