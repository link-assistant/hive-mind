import { createHash, randomUUID } from 'node:crypto';
import { sanitizeForPublication } from '../logging/sanitize/token-sanitization.mjs';
import { commentIdFor } from '../git-hosting/hosts.mjs';
import { postKillRecoveryNotice } from './kill/recovery.mjs';

// The body, receipt, and persisted acknowledgement form one update. A later
// phase can replace the body only after the previous request has settled.
const pending = new WeakMap();
function serialize(info, operation) {
  const previous = pending.get(info) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  pending.set(info, result);
  return result.finally(() => {
    if (pending.get(info) === result) pending.delete(info);
  });
}
const fingerprint = body => createHash('sha256').update(body).digest('hex');

export function sendRecoveryNotice(info, options) {
  return serialize(info, () => send(info, options));
}

// Keep uncertain creates out of the worker log. Only the controller writes
// these receipts. On restart, check the author's paginated conversation
// before retrying. Later phases on the same card replace a stale pending edit.
async function send(info, { state, target, body, persist, runCommand, verbose, onAction }) {
  const clean = await sanitizeForPublication(body);
  const identity = state.kind === 'terminal' ? JSON.stringify([info.sessionId, info.executionUuid, info.launchAttempt, info.startTime, target, state.attempt]) : null;
  const last = identity && info.terminalNotice?.identity === identity ? info.terminalNotice : null;
  const notices = (info.recoveryNotices ??= []);
  let item = notices.find(entry => entry.target === target && entry.attempt === state.attempt && entry.kind === state.kind && (!entry.identity || entry.identity === identity));
  if (!item) {
    // A heartbeat refreshes the local observation time. It need not rewrite
    // a confirmed comment unless something else changed on this attempt.
    const prior = state.githubReceipt;
    if (prior && prior.url === state.commentUrl && commentIdFor(target, prior.url) && prior.digest === lifecycleDigest(clean)) {
      onAction?.('unchanged');
      return true;
    }
    if (last && last.digest === fingerprint(clean)) {
      onAction?.('unchanged');
      state.commentUrl = last.commentUrl;
      return true;
    }
    item = { target, attempt: state.attempt, kind: state.kind, receipt: last?.receipt || randomUUID(), commentUrl: last?.commentUrl || state.commentUrl };
    notices.push(item);
  }
  if (identity) item.identity = identity;
  item.body = clean;
  const posted = await deliver(info, item, { persist, runCommand, verbose, onAction });
  if (posted) state.commentUrl = item.commentUrl;
  return posted;
}

const lifecycleDigest = body => fingerprint(body.replace(/^Updated: [^\n]+$/m, ''));

async function deliver(info, item, { persist, runCommand, verbose, onAction }) {
  const reconcile = Boolean(item.submitted);
  item.submitted = true;
  if ((await persist()) === false) {
    item.submitted = reconcile;
    return false;
  }
  if (reconcile) onAction?.('retry');
  const result = await postKillRecoveryNotice({ pullRequestUrl: item.target, commentUrl: item.commentUrl, receipt: item.receipt, reconcile, onAction, body: item.body, fileSuffix: 'lifecycle-' + item.receipt, runCommand, verbose });
  if (!result.posted || !result.url?.startsWith(item.target + '#')) return false;
  item.commentUrl = result.url;
  if (item.identity) info.terminalNotice = { identity: item.identity, commentUrl: result.url, receipt: item.receipt, digest: fingerprint(item.body) };
  const state = info.recoveryLifecycle;
  if (state?.kind === item.kind && state.attempt === item.attempt && (!state.commentUrl || state.commentUrl.startsWith(item.target + '#'))) {
    state.commentUrl = result.url;
    state.githubReceipt = { url: result.url, digest: lifecycleDigest(item.body) };
  }
  info.recoveryNotices = info.recoveryNotices.filter(entry => entry !== item);
  try {
    if ((await persist()) !== false) return true;
  } catch (error) {
    info.recoveryNotices.push(item);
    throw error;
  }
  info.recoveryNotices.push(item);
  return false;
}
export function retryRecoveryNotices(info, options) {
  return serialize(info, async () => {
    for (const item of info.recoveryNotices || []) {
      if (!(await deliver(info, item, options))) return false;
    }
    return true;
  });
}
