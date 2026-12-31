import { conversationPath, currentHost } from '../../git-hosting/context.mjs';
import { quietProbe } from '../../runtime/quiet-probe.mjs';
import { isCommentByCurrentIdentity, resolveCommentAuthorLogins } from '../auth/identity.mjs';
import { AUTO_MERGE_BLOCKED_MARKER, READY_FOR_REVIEW_MARKER, READY_TO_MERGE_MARKER, SOLUTION_DRAFT_LOG_MARKER, readCommentPages } from '../comments/tool-comments.mjs';

export const marker = '<!-- hive-mind:delivery -->';
export const end = '<!-- /hive-mind:delivery -->';
export const pendingDelivery = '\n\n' + marker + '\n### After merge\n\n- Post-merge CI pending\n- Requirements, release and deployment unverified\n' + end;

const headings = [`## ⚠️ ${AUTO_MERGE_BLOCKED_MARKER}\n\nAuto-merge (\`--auto-merge\`) cannot merge this pull request because `, `## ⚠️ ${AUTO_MERGE_BLOCKED_MARKER}: this pull request is ready`, `## ⚠️ ${AUTO_MERGE_BLOCKED_MARKER}: resolve the blockers below`, `## 🟡 ${READY_FOR_REVIEW_MARKER} — blocked by `, `## ✅ ${READY_TO_MERGE_MARKER}\n\nThis pull request is now ready to be merged`];
const generated = row => headings.some(prefix => row.body.startsWith(prefix));
function attachedLog(body) {
  const start = body.search(/\r?\n\r?\n## [^\n]*Solution Draft Log/);
  if (start < 0) return '';
  const suffix = body.slice(start);
  return suffix.includes(SOLUTION_DRAFT_LOG_MARKER) ? suffix : '';
}

// null is a confirmed absence. A failed or raced edit must never cause a
// second notification. The list endpoint scopes IDs to this PR, then read
// the individual target again before replacing its generated status.
export async function reconcileNotice(post, options, { matches = generated, replace } = {}) {
  const { $, owner, repo, targetNumber, body } = options;
  if (!$ || !targetNumber) return null;
  try {
    const rows = await readCommentPages($, probe => probe`gh api ${conversationPath(owner, repo, targetNumber)} --paginate --slurp`);
    if (rows.some(row => typeof row.body !== 'string' || row.errors || row.error)) throw new Error('Incomplete comment history');
    if (!rows.some(matches)) return null;
    const authors = await resolveCommentAuthorLogins({ $, env: {} });
    if (!authors?.length) throw new Error('Unknown author');
    const previous = rows.findLast(row => matches(row) && isCommentByCurrentIdentity(row, authors));
    if (!previous) return null;
    const { id } = previous;
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('Invalid comment ID');
    const path = conversationPath(owner, repo, targetNumber, 'pull', id);
    const update = replace ? await replace(previous) : null;
    const read = await quietProbe($, { signal: AbortSignal.timeout(10000) })`gh api ${path}`;
    if (read.code !== 0) throw new Error('Comment unreadable');
    const row = JSON.parse(read.stdout.toString());
    if (row?.id !== id || row.body !== previous.body || row.errors || row.error || !isCommentByCurrentIdentity(row, authors)) throw new Error('Comment changed');
    if (currentHost().name === 'github' && row.issue_url?.toLowerCase() !== `https://api.github.com/repos/${owner}/${repo}/issues/${targetNumber}`.toLowerCase()) throw new Error('Wrong target');
    const replacement = replace ? update : body + attachedLog(row.body);
    if (row.body.trim() === replacement.trim()) return { ok: true, skipped: 'duplicate' };
    const result = await post({ ...options, body: replacement, commentId: id, verifyReceipt: true });
    return { ok: result?.ok === true && String(result.commentId) === String(id) };
  } catch {
    return { ok: false };
  }
}

// A merge observed on restart may have been manual. Update an existing
// readiness notice without claiming authorship, issue closure or a new send.
export async function refreshMergedNotice(post, options, pr, warn = console.warn) {
  if (pr?.merged !== true || pr.state !== 'closed' || pr.number !== Number(options.targetNumber) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(pr.head?.sha)) return;
  const result = await reconcileNotice(post, { ...options, body: '<!-- hive-mind:merge-observed -->\n## 🎉 Pull request merged\n\nThe provider reports this pull request as merged. Check the linked issues for their current state.' + pendingDelivery });
  if (result?.ok === false) warn('The pull request merged. Check its previous readiness notice before editing it again.');
}
