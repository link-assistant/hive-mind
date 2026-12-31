// The authorized handler alone can create an issue. A later poller can
// inspect the remote marker, but cannot repeat the write under a new identity.
import { randomUUID } from 'node:crypto';
import { getProvider, parseUrl } from '../../git-hosting/index.mjs';
import { createOperations } from '../../network/operations.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';

const service = 'task-issue';

function issueUrl(target, issue) {
  const actual = parseUrl(issue?.url ?? '');
  if (!actual?.valid || actual.type !== 'issue' || actual.provider !== target.provider || actual.owner !== target.owner || actual.repo !== target.repo || actual.number !== issue.number || issue.pull_request) return;
  return actual.canonical;
}

export function taskIssues({ db, transaction, now, issueProvider = getProvider, results }) {
  const operations = createOperations({
    db,
    transaction,
    now,
    attemptMs: 90000,
    onChange(row) {
      // Re-enter routing and authorization only after a proved refusal
      // or a connection failure known to precede dispatch.
      if (row.status === 'ready') {
        db.prepare("UPDATE receipts SET state='pending',reason='retry unsent task issue',next=? WHERE bot=? AND id=? AND reason='verify task issue'").run(row.ready, row.owner, row.operation);
        return;
      }
      if (!['confirmed', 'blocked'].includes(row.status)) return;
      const url = JSON.parse(row.receipt)?.url;
      if (row.status === 'blocked' && operations.outcome(row)?.effect === 'unknown') {
        // Retain the private marker for reconciliation. Denial on the
        // read-back cannot establish that the original create was rejected.
        results.issueResult(row.owner, row.operation, 'Could not verify issue creation (' + row.reason + '). The issue may already exist. Check the repository before retrying.');
        return;
      }
      const text = url ? 'Created issue:\n' + url + '\n\nReply to this message with /solve to start a solution.' : 'Issue creation stopped (' + row.reason + '). Check the repository before retrying.';
      results.issueResult(row.owner, row.operation, text);
      db.prepare("UPDATE network_operations SET intent='null' WHERE service=? AND owner=? AND operation=?").run(service, row.owner, row.operation);
    },
  });
  db.exec("CREATE TRIGGER IF NOT EXISTS forget_task_issue AFTER DELETE ON receipts BEGIN DELETE FROM network_operations WHERE service='task-issue' AND owner=cast(old.bot AS TEXT) AND operation=cast(old.id AS TEXT); END;");
  const adapter = authorization => ({
    async apply({ intent, signal }) {
      if (!authorization) throw new Error('Issue creation requires an authorized handler');
      signal.throwIfAborted();
      if (authorization.create) return authorization.create(intent);
      // Bypass the standalone CLI helper's retry loop. One journal lease
      // owns exactly one native create, including response body parsing.
      const target = parseUrl(intent.repository.url);
      const provider = issueProvider(target.provider ?? 'github', { signal, maxAttempts: 1 });
      return provider.createIssue({ owner: target.owner, repo: target.repo, title: intent.title, body: intent.body, requireIssueIdentity: true });
    },
    async verify({ intent, signal }, response) {
      const target = parseUrl(intent.repository.url);
      if (response === undefined) {
        const provider = issueProvider(target.provider ?? 'github', { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
        const issues = await provider.listIssues({ owner: target.owner, repo: target.repo, state: 'all', limit: 100, requireIssueIdentity: true });
        // A bounded listing can confirm a positive match. Missing, edited,
        // incomplete or ambiguous records never authorize another creation.
        const matches = issues.filter(issue => issue.title === intent.title && issue.body?.trim() === intent.body.trim());
        if (matches.length !== 1) return { status: 'unknown' };
        [response] = matches;
      }
      // Legacy callbacks can supply just the native number and URL.
      // Never accept conflicting content, or a provider receipt missing
      // the creation marker. The verifier can still read it back later.
      if ((!authorization?.create || response?.title !== undefined) && response?.title !== intent.title) return { status: 'unknown' };
      if ((!authorization?.create || response?.body !== undefined) && (typeof response?.body !== 'string' || response.body.trim() !== intent.body.trim())) return { status: 'unknown' };
      const url = issueUrl(target, response);
      return url ? { status: 'confirmed', receipt: { url } } : { status: 'unknown' };
    },
  });
  async function submit(bot, id, attempt, input, create) {
    const target = parseUrl(input.repository.url);
    if (!target?.valid || target.type !== 'repo') throw new Error('Invalid issue repository');
    const title = await sanitizeForPublication(input.title);
    const body = (await sanitizeForPublication(input.body)).trimEnd();
    const key = { service, owner: bot, operation: id, part: 0 };
    const admitted = transaction(() => {
      if (!db.prepare("UPDATE receipts SET state='ambiguous', reason='verify task issue' WHERE bot=? AND id=? AND state='claimed' AND attempts=?").run(bot, id, attempt).changes) return false;
      const prior = operations.get(key);
      if (prior) {
        const saved = JSON.parse(prior.intent);
        if (prior.status !== 'ready' || saved.repository.url !== input.repository.url || saved.title !== title || saved.body.replace(/\n\n<!-- hive-mind:task-issue:[a-f0-9-]+ -->$/, '') !== body) throw new Error('Task issue identity conflict');
      } else {
        const marker = '<!-- hive-mind:task-issue:' + randomUUID() + ' -->';
        operations.enqueue({ ...key, intent: { repository: input.repository, title, body: body + '\n\n' + marker } });
      }
      return true;
    });
    if (admitted) await operations.run(key, adapter({ create }));
  }
  async function reconcile(bot, signal) {
    // An owner may have stopped between enqueue and acquiring the first
    // lease. Restore only that undispatched command after its handler expires.
    db.prepare(
      `UPDATE receipts SET state='pending',reason='retry unsent task issue' WHERE bot=? AND reason='verify task issue' AND next<=?
      AND EXISTS (SELECT 1 FROM network_operations WHERE service='task-issue' AND owner=cast(receipts.bot AS TEXT) AND operation=cast(receipts.id AS TEXT) AND status='ready' AND attempts=0)`
    ).run(bot, now());
    const batch = db.prepare("SELECT service,owner,operation,part FROM network_operations WHERE service=? AND owner=? AND ready<=? AND lease<=? AND status='verify' ORDER BY ready LIMIT 4").all(service, String(bot), now(), now());
    await Promise.all(batch.map(row => operations.run(row, adapter(), signal)));
  }
  return { submit, reconcile };
}
