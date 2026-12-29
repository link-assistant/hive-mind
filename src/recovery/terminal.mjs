// Solve can finish while a detached output follower is behind. Keep the
// decision and acknowledged publication separate from both stdout and exit.
import { flushOutput } from '../lib/runtime/flush-output.mjs';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, opendir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { solveLockDirectory } from './ownership.mjs';
import { prepareStorageDirectory } from '../lib/runtime/storage-directory.mjs';
import { taskUuidPattern } from '../lib/cli/tasks/launch-failure.mjs';
import { buildUrl, hosts, validPath } from '../lib/git-hosting/hosts.mjs';
import { taskLink, taskLinks } from '../lib/sessions/task-target.mjs';

export async function writeEvidence(directory, name, data) {
  await prepareStorageDirectory(directory);
  const temporary = join(directory, '.' + randomUUID());
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(data) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(directory, name));
    const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function readEvidence(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 16384 || stat.nlink !== 1) return;
    const bytes = Buffer.alloc(stat.size);
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== stat.size || bytes.at(-1) !== 10) return;
    return JSON.parse(bytes.toString());
  } catch {
    return undefined;
  } finally {
    await file?.close();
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

export function notePublishedLog({ owner, repo, targetType, targetNumber }, posted) {
  const item = current?.data;
  if (item && targetType === 'pr' && item.owner === owner && item.repo === repo && item.prNumber === Number(targetNumber) && posted?.ok && comment(posted.commentId)) item.logCommentId = String(posted.commentId);
}

export async function flushDecision(stream = process.stdout) {
  if (!current?.data.at) return;
  current.data.output = await flushOutput(stream);
  await persistDecision();
}

export async function persistDecision(result, now = Date.now()) {
  if (!current) return;
  const { data, root } = current;
  if (result) {
    delete data.output;
    data.at = now;
    data.reason = reason(result.reason);
    data.success = result.success === true;
    data.head = sha(result.checkedHeadSha) ? result.checkedHeadSha : null;
  }
  if (!data.at) return;
  try {
    await writeEvidence(directory(root, data.session), data.run + '.json', data);
    return true;
  } catch (error) {
    console.warn('[solve] Cannot persist decision', error.code || 'unknown');
    return false;
  }
}

// Match the attempt window and original target. Never apply a previous
// decision to a resumed execution, or let an attachment change the exit.
export async function readDecision(attempt, { home, root = process.env.HIVE_MIND_SOLVE_LOCKS || solveLockDirectory(home) } = {}) {
  const session = [attempt.launchSession, attempt.sessionId, attempt.sessionName, attempt.session, attempt.options?.sessionName, attempt.attempt?.sessionName].find(value => taskUuidPattern.test(value));
  const start = new Date(attempt.startedAt ?? attempt.startTime ?? NaN).getTime();
  const end = new Date(attempt.finishedAt ?? attempt.endTime ?? Date.now()).getTime();
  if (!session || !Number.isFinite(start) || !Number.isFinite(end)) return;
  const targets = taskLinks(attempt).map(taskLink).filter(Boolean);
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
      decision = { prUrl, at: new Date(item.at).toISOString(), decision: item.success ? 'success' : 'stopped', reason: reason(item.reason), ...(['flushed', 'error', 'closed', 'timeout'].includes(item.output) && { output: item.output }), ...(sha(item.head) && { checkedHeadSha: item.head }), ...(comment(item.logCommentId) && { logCommentId: String(item.logCommentId) }) };
    }
  } catch {
    return undefined;
  }
  return decision;
}
