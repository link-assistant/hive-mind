#!/usr/bin/env node
/**
 * Issue #4219 / #4261: auto-continue skipped an open placeholder PR (it still
 * had its `.gitkeep`/`CLAUDE.md` and was younger than 24 h) as "active", even
 * though the session working on it had been killed — and then opened a
 * sibling PR for the same issue. This module tells a dead placeholder PR from
 * an active one using the PR's own timeline: the comments hive-mind posts when
 * a working session starts, ends, is killed, or is being recovered.
 *
 * The latest such comment (by creation time) decides:
 *   - a session start/resume, or a recovery lifecycle comment → active
 *     (a session is running, or a recovery is about to run);
 *   - a kill notice that does not announce a restart, or a "session completed"
 *     comment → dead (nobody is working on the PR any more, so continue it).
 *
 * No hive-mind comment at all keeps today's behaviour (active).
 */

import { AI_WORK_SESSION_COMPLETED_MARKER, AI_WORK_SESSION_RESUMED_MARKER, AI_WORK_SESSION_STARTED_MARKER, AUTO_RESTART_ON_LIMIT_RESET_MARKER, AUTO_RESUME_ON_LIMIT_RESET_MARKER, INTERACTIVE_SESSION_STARTED_MARKER, RECOVERY_LIFECYCLE_MARKER, SESSION_FORCE_KILLED_MARKER } from './tool-comments.lib.mjs';
import { KILL_RECOVERY_NOTICE_MARKER } from './session-kill-recovery.lib.mjs';
import { QUIET_PROBE } from './quiet-probe.lib.mjs';

/** A hung `gh` must not hold up solve's start: the PR is then treated as active. */
const COMMENTS_TIMEOUT_MS = 60_000;

const START_MARKERS = [AI_WORK_SESSION_STARTED_MARKER, AI_WORK_SESSION_RESUMED_MARKER, AUTO_RESUME_ON_LIMIT_RESET_MARKER, AUTO_RESTART_ON_LIMIT_RESET_MARKER, INTERACTIVE_SESSION_STARTED_MARKER];

/** A kill notice that says a replacement session is already running. */
const RESTART_ANNOUNCED = /restarted after|outcome pending/i;

/**
 * Classify one comment body as a session event, or `null` when it is not one.
 *
 * @param {string} body
 * @returns {'start'|'recovering'|'killed'|'completed'|null}
 */
export function classifySessionComment(body) {
  const text = typeof body === 'string' ? body : '';
  if (!text) return null;
  // Order matters: a recovery lifecycle comment quotes kill details.
  if (text.includes(RECOVERY_LIFECYCLE_MARKER)) return 'recovering';
  if (text.includes(KILL_RECOVERY_NOTICE_MARKER)) {
    const title = text.split('\n').find(line => line.startsWith('## ')) || '';
    return RESTART_ANNOUNCED.test(title) ? 'recovering' : 'killed';
  }
  // A force-killed comment announces its own retry, so the session lives on.
  if (text.includes(SESSION_FORCE_KILLED_MARKER)) return 'recovering';
  if (START_MARKERS.some(marker => text.includes(marker))) return 'start';
  if (text.includes(AI_WORK_SESSION_COMPLETED_MARKER)) return 'completed';
  return null;
}

/**
 * Decide from a PR's comments whether its working session is dead.
 *
 * @param {Array<{created_at?: string, createdAt?: string, body?: string}>} comments
 * @returns {{ dead: boolean, reason: string, at: string|null }}
 */
export function classifyPullRequestSession(comments) {
  let latest = null;
  for (const comment of Array.isArray(comments) ? comments : []) {
    const kind = classifySessionComment(comment?.body);
    if (!kind) continue;
    const at = comment.created_at || comment.createdAt || null;
    const time = Date.parse(at);
    if (!Number.isFinite(time)) continue;
    // `>=` keeps the later comment of two posted in the same second.
    if (!latest || time >= latest.time) latest = { kind, at, time };
  }
  if (!latest) return { dead: false, reason: 'no-session-comments', at: null };
  if (latest.kind === 'killed') return { dead: true, reason: 'killed', at: latest.at };
  if (latest.kind === 'completed') return { dead: true, reason: 'completed', at: latest.at };
  return { dead: false, reason: latest.kind, at: latest.at };
}

/**
 * Fetch a PR's comments and classify its working session. Any failure keeps
 * the PR active, so a flaky API can never make two sessions share a PR.
 *
 * @param {Object} options
 * @param {Function} options.$ - command-stream `$` (called with options, then as a tag)
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number} options.prNumber
 * @returns {Promise<{ dead: boolean, reason: string, at: string|null }>}
 */
export async function detectDeadPullRequestSession({ $, owner, repo, prNumber }) {
  try {
    const result = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(COMMENTS_TIMEOUT_MS) })`gh api repos/${owner}/${repo}/issues/${prNumber}/comments --paginate --jq '.[] | {created_at, body} | @json'`;
    if (result?.code !== 0) return { dead: false, reason: 'comments-unavailable', at: null };
    const comments = String(result.stdout || '')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    return classifyPullRequestSession(comments);
  } catch {
    return { dead: false, reason: 'comments-unavailable', at: null };
  }
}

/** Log line for a dead placeholder PR that auto-continue now resumes. */
export function describeDeadSessionReuse(pr, verdict) {
  const why = verdict.reason === 'completed' ? 'its last working session ended' : 'its last working session was killed';
  return `✅ Auto-continue: Using PR #${pr.number} (placeholder still present, but ${why}${verdict.at ? ` at ${verdict.at}` : ''}; continuing it instead of opening a duplicate, branch: ${pr.headRefName})`;
}
