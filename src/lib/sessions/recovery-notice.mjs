import { randomUUID } from 'node:crypto';
import { sanitizeForPublication } from '../logging/sanitize/token-sanitization.mjs';
import { postKillRecoveryNotice } from './kill/recovery.mjs';

// Keep uncertain creates out of the worker log. Only the controller writes
// these receipts. On restart, check the author's paginated conversation
// before retrying. Later phases on the same card replace a stale pending edit.
export async function sendRecoveryNotice(info, { state, target, body, persist, runCommand, verbose }) {
  const notices = (info.recoveryNotices ??= []);
  let item = notices.find(entry => entry.target === target && entry.attempt === state.attempt && entry.kind === state.kind);
  if (!item) {
    item = { target, attempt: state.attempt, kind: state.kind, receipt: randomUUID(), commentUrl: state.commentUrl };
    notices.push(item);
  }
  item.body = await sanitizeForPublication(body);
  const posted = await deliver(info, item, { persist, runCommand, verbose });
  if (posted) state.commentUrl = item.commentUrl;
  return posted;
}

async function deliver(info, item, { persist, runCommand, verbose }) {
  const reconcile = Boolean(item.submitted);
  item.submitted = true;
  if ((await persist()) === false) {
    item.submitted = reconcile;
    return false;
  }
  const result = await postKillRecoveryNotice({ pullRequestUrl: item.target, commentUrl: item.commentUrl, receipt: item.receipt, reconcile, body: item.body, fileSuffix: 'lifecycle-' + item.receipt, runCommand, verbose });
  if (!result.posted || !result.url?.startsWith(item.target + '#')) return false;
  item.commentUrl = result.url;
  const state = info.recoveryLifecycle;
  if (state?.kind === item.kind && state.attempt === item.attempt && (!state.commentUrl || state.commentUrl.startsWith(item.target + '#'))) state.commentUrl = result.url;
  info.recoveryNotices = info.recoveryNotices.filter(entry => entry !== item);
  if ((await persist()) === false) {
    info.recoveryNotices.push(item);
    return false;
  }
  return true;
}
export async function retryRecoveryNotices(info, options) {
  for (const item of info.recoveryNotices || []) {
    if (!(await deliver(info, item, options))) return false;
  }
  return true;
}
