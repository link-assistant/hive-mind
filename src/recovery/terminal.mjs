// Solve can finish while a detached output follower is behind. Keep the
// decision and acknowledged publication separate from both stdout and exit.
import { flushOutput } from '../lib/runtime/flush-output.mjs';
import { randomUUID } from 'node:crypto';
import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { solveLockDirectory } from './ownership.mjs';
import { taskUuidPattern } from '../lib/cli/tasks/launch-failure.mjs';
import { buildUrl, hosts, validPath } from '../lib/git-hosting/hosts.mjs';
import { taskLink, taskLinks } from '../lib/sessions/task-target.mjs';

import { readRecord, writeEvidence } from './evidence-file.mjs';
export { writeEvidence };

export async function readEvidence(path) {
  try {
    return await readRecord(path);
  } catch {
    return undefined;
  }
}

const sha = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const comment = value => (typeof value === 'string' || Number.isSafeInteger(value)) && /^[1-9]\d{0,19}$/.test(String(value));
const directory = (root, session) => join(root, 'decisions', session);
const reason = value => (typeof value === 'string' && /^[a-z][a-z0-9_-]{0,79}$/.test(value) ? value : 'unknown');
let current;
export function beginDecision({ provider, owner, repo, prNumber, issueNumber, session = process.env.HIVE_MIND_PARENT_SESSION_ID || process.env.HIVE_MIND_SOLVE_SESSION || randomUUID(), root = process.env.HIVE_MIND_SOLVE_LOCKS || solveLockDirectory(), started = Date.now() }) {
  current = undefined;
  if (!taskUuidPattern.test(session) || !Object.hasOwn(hosts, provider) || !validPath(owner) || !validPath(repo) || !Number.isSafeInteger(Number(prNumber)) || !(prNumber > 0)) return;
  current = { root, data: { session, run: randomUUID(), started, provider, owner, repo, prNumber: Number(prNumber), ...(issueNumber > 0 && { issueNumber: Number(issueNumber) }) } };
  return session;
}

export async function notePublishedLog({ owner, repo, targetType, targetNumber }, posted) {
  const item = current?.data;
  if (item && targetType === 'pr' && item.owner === owner && item.repo === repo && item.prNumber === Number(targetNumber) && posted?.ok && comment(posted.commentId)) {
    item.logCommentId = String(posted.commentId);
    // A later cleanup is not guaranteed after publication.
    if (item.at) return persistDecision();
  }
}

export async function flushDecision(stream = process.stdout) {
  const run = current;
  if (!run?.data.at) return;
  run.data.output = await flushOutput(stream);
  await saveDecision(run);
}

export async function persistDecision(result, now = Date.now(), { publicationIncomplete, developmentLogIncomplete } = {}) {
  if (!current) return;
  const { data } = current;
  if (result) {
    delete data.output;
    data.at = now;
    data.reason = reason(result.reason);
    data.success = result.success === true;
    data.head = sha(result.checkedHeadSha) ? result.checkedHeadSha : null;
  }
  if (developmentLogIncomplete === true) data.developmentLogIncomplete = true;
  if (publicationIncomplete === true) {
    data.publicationIncomplete = true;
    delete data.logCommentId;
  }
  if (data.at) return saveDecision(current);
}

function saveDecision(run) {
  // Serialize replacement of a single run's evidence. A slow earlier write
  // must never replace an acknowledged upload or a later handoff.
  const { root, data } = run;
  const snapshot = { ...data };
  run.pending = (run.pending ?? Promise.resolve()).then(async () => {
    try {
      await writeEvidence(directory(root, data.session), data.run + '.json', snapshot);
      return true;
    } catch (error) {
      console.warn('[solve] Cannot persist decision', error.code || 'unknown');
      return false;
    }
  });
  return run.pending;
}

// Match the attempt window and original target. Never apply a previous
// decision to a resumed execution, or let an attachment change the exit.
export async function readDecision(attempt, { home, root = process.env.HIVE_MIND_SOLVE_LOCKS || solveLockDirectory(home) } = {}) {
  const session = [attempt.launchSession, attempt.sessionId, attempt.sessionName, attempt.session, attempt.options?.sessionName, attempt.attempt?.sessionName].find(value => taskUuidPattern.test(value));
  const start = new Date(attempt.startedAt ?? attempt.startTime ?? NaN).getTime();
  const end = new Date(attempt.finishedAt ?? attempt.endTime ?? Date.now()).getTime();
  if (!session || !Number.isFinite(start) || !Number.isFinite(end)) return;
  // The live PR card can discover an issue after the decision was saved.
  // Its navigation links are not submitted targets. Keep checking explicit
  // issue and coordinator targets and every recorded PR identity.
  const submitted = taskLink(attempt.url || attempt.urlContext?.normalized);
  const identity = submitted?.type === 'pull' ? { ...attempt, resolvedIssueUrl: undefined, urlContext: { ...attempt.urlContext, resolvedIssueUrl: undefined } } : attempt;
  const targets = taskLinks(identity).map(taskLink).filter(Boolean);
  if (!targets.length) return;
  let decision;
  try {
    const path = directory(root, session);
    let entries = 0;
    for await (const entry of await opendir(path)) {
      if (++entries > 64) return;
      if (!entry.isFile() || !entry.name.endsWith('.json') || !taskUuidPattern.test(entry.name.slice(0, -5))) continue;
      const item = await readEvidence(join(path, entry.name));
      if (!item || item.session !== session || item.run !== entry.name.slice(0, -5) || !Number.isSafeInteger(item.started) || !Number.isSafeInteger(item.at) || item.at < item.started || typeof item.success !== 'boolean') return;
      if (item.started < start || item.at > end) continue;
      // A coordinator can run more than one solve. Never select an
      // arbitrary child as proof that the enclosing task succeeded.
      if (decision || !validPath(item.owner) || !validPath(item.repo) || !Number.isSafeInteger(item.prNumber) || item.prNumber <= 0 || targets.some(t => (t.provider || 'github') !== item.provider || t.owner.toLowerCase() !== item.owner.toLowerCase() || t.repo.toLowerCase() !== item.repo.toLowerCase() || (t.type === 'pull' && Number(t.number) !== item.prNumber) || (t.type === 'issue' && Number(t.number) !== item.issueNumber))) return;
      const prUrl = buildUrl({ provider: item.provider, owner: item.owner, repo: item.repo, type: 'pull', number: item.prNumber });
      const issueUrl = submitted?.type === 'repo' && Number.isSafeInteger(item.issueNumber) && item.issueNumber > 0 ? buildUrl({ provider: item.provider, owner: item.owner, repo: item.repo, type: 'issue', number: item.issueNumber }) : null;
      decision = { prUrl, ...(issueUrl && { issueUrl }), at: new Date(item.at).toISOString(), decision: item.success ? 'success' : 'stopped', reason: reason(item.reason), ...(['flushed', 'error', 'closed', 'timeout'].includes(item.output) && { output: item.output }), ...(sha(item.head) && { checkedHeadSha: item.head }), ...(item.developmentLogIncomplete === true && { developmentLogIncomplete: true }), ...(item.publicationIncomplete === true ? { publicationIncomplete: true } : comment(item.logCommentId) && { logCommentId: String(item.logCommentId) }) };
    }
  } catch {
    return undefined;
  }
  return decision;
}
