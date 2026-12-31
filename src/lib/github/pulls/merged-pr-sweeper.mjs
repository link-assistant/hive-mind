import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { getProvider } from '../../git-hosting/index.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
/**
 * The merged-PR sweeper (issue #3356).
 *
 * Merges done in the GitHub UI, with a person's `gh pr merge`, by GitHub
 * auto-merge or a merge queue run no Hive Mind code, so the issues they close
 * stay open after a merge into a non-default branch or a GitHub miss. The
 * Telegram bot and `hive` therefore check, every 5 minutes, the pull requests
 * merged in the last 24 h plus gaps since the last verified search. They
 * use the same {@link closeIntendedIssuesAfterMerge} as the merge paths.
 *
 * A state file keeps the time the sweeper was first enabled and the pull
 * requests already checked: nothing is checked twice, and a pull request
 * merged before the feature was enabled is never touched unless a backfill is
 * requested with `since`. Pull requests merged in the last 5 minutes wait for
 * the next run, so the merge path's own check (and GitHub) goes first.
 *
 * A pull request whose check keeps failing (an issue the token may not close)
 * is given up after {@link MAX_SWEEP_ATTEMPTS} runs instead of every 5 minutes
 * for a day. In report mode a pull request with issues left open is not marked
 * checked, so turning closing on later still closes them. The bot and `hive`
 * on one host share the state file, so a sweep holds a lock next to it.
 */
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ghJson, runLinkGh } from '../issues/issue-link-verification.mjs';
import { closeIntendedIssuesAfterMerge, fetchMergedPullRequestSnapshot, formatIssueClosingReport, issueClosingOptions } from '../issues/post-merge-issue-closing.mjs';
import { withStateLock } from '../../runtime/state-lock.mjs';

export const SWEEP_INTERVAL_MS = 5 * 60_000;
export const SWEEP_WINDOW_MS = 24 * 60 * 60_000;
export const SWEEP_GRACE_MS = 5 * 60_000;
const MAX_SEARCH_PAGES = 10;
export const MAX_SWEEP_ATTEMPTS = 6;

export const defaultSweeperStatePath = (env = process.env) => env.HIVE_MIND_MERGED_PR_SWEEPER_STATE || join(homedir(), '.hive-mind', 'merged-pr-sweeper.json');

/** The search qualifier for where a process works: `repo:o/r`, `user:o` (users and organizations) or `author:@me`. */
export function sweepScope({ owner = null, repo = null, author = null } = {}) {
  if (owner && repo) return `repo:${owner}/${repo}`;
  if (owner) return `user:${owner}`;
  if (author) return `author:${author}`;
  throw new Error('A sweep scope needs an owner, a repository or an author');
}

/** Pull requests merged at or after `since` (ISO), as [{ owner, repo, number, mergedAt, url }]. */
export async function searchMergedPullRequests({ scope, since, now = Date.now(), run = runLinkGh }) {
  const found = [];
  const identities = new Set();
  const incomplete = () => new Error(`Incomplete merged pull request search since ${since} (${scope})`);
  const add = pr => {
    const id = `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();
    if (!pr.owner || !pr.repo || !Number.isSafeInteger(pr.number) || pr.number <= 0 || !validTime(pr.mergedAt) || identities.has(id)) throw incomplete();
    identities.add(id);
    if (Date.parse(pr.mergedAt) >= Date.parse(since)) found.push(pr);
  };
  if (currentHost().name !== 'github') {
    const p = getProvider();
    const [kind, value] = scope.split(':');
    if (!value || !['repo', 'user'].includes(kind)) throw new Error('A project or namespace is required to search merged changes');
    const parts = value.split('/');
    const repo = parts.pop();
    const projects = kind === 'repo' ? [{ owner: { login: parts.join('/') }, name: repo }] : await p.listProjects(value);
    for (const project of projects) {
      const target = { owner: project.owner.login, repo: project.name };
      for (const pr of await p.listPullRequests({ ...target, state: 'merged' })) {
        add({ ...target, number: pr.number, mergedAt: pr.mergedAt, url: pr.url });
      }
    }
    return found;
  }
  // GitHub only exposes the first thousand results. Bisect at whole
  // seconds so neither side can skip or double-count a boundary merge.
  // Bound requests per sweep even if a provider keeps reporting overflow.
  let remaining = 40;
  const timestamp = seconds => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
  const search = async (from, through, qualifier) => {
    const offset = identities.size;
    let total;
    for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
      if (!remaining--) throw incomplete();
      const response = await ghJson(run, ['api', '-X', 'GET', 'search/issues', '-f', `q=is:pr is:merged ${scope} merged:${qualifier}`, '-f', 'per_page=100', '-f', `page=${page}`]);
      const items = Array.isArray(response?.items) ? response.items : null;
      total ??= response?.total_count;
      if (!items || response.incomplete_results !== false || !Number.isSafeInteger(total) || total < 0 || total !== response.total_count) throw incomplete();
      if (total > MAX_SEARCH_PAGES * 100) {
        const middle = Math.floor((from + through) / 2);
        if (!(middle > from)) throw incomplete();
        await search(from, middle - 1, timestamp(from) + '..' + timestamp(middle - 1));
        await search(middle, through, timestamp(middle) + '..' + timestamp(through));
        if (identities.size - offset !== total) throw incomplete();
        return;
      }
      if (items.length !== Math.min(100, total - (identities.size - offset))) throw incomplete();
      for (const item of items) {
        const match = String(item.repository_url || '').match(/\/repos\/([^/]+)\/([^/]+)$/);
        if (!match || !item.pull_request || (scope.startsWith('repo:') && scope.slice(5).toLowerCase() !== (match[1] + '/' + match[2]).toLowerCase())) throw incomplete();
        add({ owner: match[1], repo: match[2], number: item.number, mergedAt: item.pull_request.merged_at, url: item.pull_request.html_url || item.html_url || null });
      }
      if (identities.size - offset === total) break;
    }
  };
  await search(Math.floor(Date.parse(since) / 1000), Math.floor(now / 1000), '>=' + since);
  return found;
}

const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const dictionary = value => value && typeof value === 'object' && !Array.isArray(value);

/**
 * The sweeper state: { enabledAt, checked: { "owner/repo#N": mergedAt },
 * reported: { key: mergedAt }, attempts: { key: count } }. A missing file
 * means "enabled now".
 */
export async function loadSweeperState(path, now = Date.now()) {
  try {
    const state = JSON.parse(await fs.readFile(path, 'utf8'));
    if (!validTime(state?.enabledAt) || !dictionary(state.checked) || ['reported', 'attempts', 'deleted', 'windows', 'delivery'].some(key => state[key] !== undefined && !dictionary(state[key])) || Object.values(state.windows || {}).some(window => !dictionary(window) || !validTime(window.nextFrom) || (window.verifiedThrough !== undefined && !validTime(window.verifiedThrough)))) throw new Error('Invalid merged-PR sweeper state. Restore the last verified window before resuming.');
    return { ...state, reported: state.reported || {}, attempts: state.attempts || {} };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { enabledAt: new Date(now).toISOString(), checked: {}, reported: {}, attempts: {} };
}

export async function saveSweeperState(path, state) {
  await fs.mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`);
  await fs.rename(temporary, path);
}

export function closureStatus(result) {
  if (result.failed.length || result.parents?.failed?.length) return 'unverified';
  if (result.skippedKeptOpen.some(entry => entry.reason === 'reopened_after_merge')) return 'reopened after merge';
  if (result.stillOpen.length || result.skippedKeptOpen.length) return 'open or excluded targets';
  if (result.deleted?.length) return 'deleted target';
  if (result.closedNotCompleted.length) return 'closed without completion';
  if (!result.intended.length) return '— no closing targets';
  return result.intended.length === result.closed.length + result.alreadyClosed.length ? 'closed' : 'unverified';
}

/**
 * One sweep over `scopes`. Each newly merged pull request is checked once;
 * one with a failed read or close is retried on the next run (within the
 * window). Mutates and returns `state`, with `results: [{ key, result }]`
 * and `errors: [{ scope|key, error }]`. Never throws.
 */
export async function sweepMergedPullRequests({ scopes, state, since = null, now = Date.now(), windowMs = SWEEP_WINDOW_MS, graceMs = SWEEP_GRACE_MS, options = {}, delivery, run = runLinkGh, logger = async () => {} }) {
  const { autoCloseLinkedIssues, allowCrossRepositoryClosing, closeCompletedParents } = issueClosingOptions(options);
  const enabled = Date.parse(state.enabledAt);
  state.windows ||= {};
  const mode = autoCloseLinkedIssues ? 'close' : 'report';
  state.reported ||= {};
  state.attempts ||= {};
  state.deleted ||= {};
  const results = [];
  const errors = [];
  const seen = new Set();
  // One more failed check; at the limit the pull request is marked checked, so it is not retried all day.
  const failedAttempt = async (key, mergedAt) => {
    state.attempts[key] = (state.attempts[key] || 0) + 1;
    if (state.attempts[key] < MAX_SWEEP_ATTEMPTS) return;
    state.checked[key] = mergedAt;
    delete state.attempts[key];
    await logger(`Merged-PR sweeper: giving up on ${key} after ${MAX_SWEEP_ATTEMPTS} failed checks; run close-linked-issues --pr for it once the cause is fixed`, { level: 'warning' });
  };
  for (const scope of scopes) {
    // Keep the normal overlap for indexing delays, but also rescan any gap
    // after downtime or a failed search. Manual --since never moves the cursor.
    const id = currentHost().hostname + '/' + scope;
    const previous = state.windows[id];
    const floor = since ? Date.parse(since) : Math.max(enabled, Math.min(now - windowMs, previous ? Date.parse(previous.nextFrom) : now));
    if (!since) state.windows[id] = { ...previous, nextFrom: new Date(floor).toISOString() };
    let nextFrom = Math.max(enabled, now - graceMs);
    let merged;
    try {
      merged = await searchMergedPullRequests({ scope, since: new Date(floor).toISOString(), now, run });
    } catch (error) {
      const message = sanitizeCredentialText(error.message);
      errors.push({ scope, error: message });
      await logger(`Merged-PR sweeper: ${message}`, { level: 'warning' });
      continue;
    }
    for (const pr of merged) {
      const prefix = currentHost().name === 'github' ? '' : currentHost().hostname + '/';
      const key = `${prefix}${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();
      const mergedAt = Date.parse(pr.mergedAt);
      if (seen.has(key) || state.checked[key] || (mode === 'report' && state.reported[key]) || !(mergedAt >= floor) || mergedAt > now - graceMs) continue;
      seen.add(key);
      try {
        const snapshot = await fetchMergedPullRequestSnapshot({ owner: pr.owner, repo: pr.repo, prNumber: pr.number, deleted: (state.deleted[prefix] ??= {}), mergedAt: pr.mergedAt, run, allowCrossRepositoryClosing });
        const result = await closeIntendedIssuesAfterMerge(snapshot, { deleted: (state.deleted[prefix] ??= {}), mode, run, logger, wait: false, closeParents: closeCompletedParents });
        if (delivery && currentHost().name === 'github' && snapshot.pr.merged && snapshot.pr.number === pr.number && /^[0-9a-f]{40}$/u.test(snapshot.pr.merge_commit_sha) && snapshot.pr.base?.ref) {
          const closure = closureStatus(result);
          state.delivery ||= {};
          state.delivery[key] = { ...state.delivery[key], scope, owner: pr.owner, repo: pr.repo, number: pr.number, mergedAt: pr.mergedAt, sha: snapshot.pr.merge_commit_sha, branch: snapshot.pr.base.ref, closure };
        }
        results.push({ key, result });
        for (const line of formatIssueClosingReport(result)) if (result.closed.length || result.failed.length || result.stillOpen.length || result.parents?.closed?.length) await logger(`Merged-PR sweeper, ${key}: ${line}`);
        if (result.failed.length || result.parents?.failed?.length) await failedAttempt(key, pr.mergedAt);
        else if (result.stillOpen.length) {
          state.reported[key] = pr.mergedAt;
          delete state.attempts[key];
        } else {
          state.checked[key] = pr.mergedAt;
          delete state.reported[key];
          delete state.attempts[key];
        }
      } catch (error) {
        const message = sanitizeCredentialText(error.message);
        errors.push({ key, error: message });
        await logger(`Merged-PR sweeper: cannot check ${key}: ${message}`, { level: 'warning' });
        await failedAttempt(key, pr.mergedAt);
      }
      if (state.attempts[key]) nextFrom = Math.min(nextFrom, mergedAt);
    }
    if (!since) state.windows[id] = { verifiedThrough: new Date(now - graceMs).toISOString(), nextFrom: new Date(nextFrom).toISOString() };
  }
  // Another scope can still need the older deduplication and retry records.
  let retainFrom = now - windowMs;
  for (const window of Object.values(state.windows)) retainFrom = Math.min(retainFrom, Date.parse(window.nextFrom));
  for (const entries of [state.checked, state.reported, ...Object.values(state.deleted)]) for (const [key, mergedAt] of Object.entries(entries)) if (Date.parse(mergedAt) < retainFrom - 60 * 60_000) delete entries[key];

  // Issue closure and delivery have independent cursors. Keep checking for
  // late registrations and reruns through the overlap, including after restart.
  if (delivery && currentHost().name === 'github') {
    for (const [key, record] of Object.entries(state.delivery || {})) {
      if (!scopes.includes(record.scope)) continue;
      try {
        const receipt = await delivery(record, run);
        if (!receipt && !record.commentId) {
          record.misses = (record.misses || 0) + 1;
          // The merge may be indexed before the notice reaches the conversation.
          if (Date.parse(record.mergedAt) < now - windowMs || record.misses >= MAX_SWEEP_ATTEMPTS) delete state.delivery[key];
        } else if (!receipt?.ok) throw new Error('Unconfirmed delivery status');
        else if (Date.parse(record.mergedAt) < now - windowMs && !record.checks?.some(check => check.state === 'pending')) delete state.delivery[key];
      } catch {
        const error = 'Could not verify the post-merge notice. Check the original comment and Actions runs.';
        errors.push({ key, error });
        await logger('Merged-PR sweeper, ' + key + ': ' + error, { level: 'warning' });
      }
    }
  }
  return Object.assign(state, { results, errors });
}

/**
 * Run {@link sweepMergedPullRequests} now and every `intervalMs`, with the
 * state in `statePath`. The timer never keeps the process alive and sweeps do
 * not overlap. Returns { stop, runOnce }.
 */
export function startMergedPullRequestSweeper({ scopes, options = {}, intervalMs = SWEEP_INTERVAL_MS, statePath = defaultSweeperStatePath(), run = runLinkGh, logger = async () => {}, setTimer = setInterval, clearTimer = clearInterval, lockTimeoutMs = 2 * 60_000 } = {}) {
  let running = null;
  const runOnce = async () => {
    if (running) return running;
    running = (async () => {
      try {
        return await withStateLock(
          'merged-pr-sweeper',
          async () => {
            const state = await loadSweeperState(statePath);
            const delivery = async record => {
              const { reconcileDelivery } = await import('../merge/delivery-status.mjs');
              const { ensureUseM } = await import('../../runtime/modules/use-m-bootstrap.mjs');
              if (!globalThis.use) await ensureUseM();
              const { $ } = await globalThis.use('command-stream');
              return reconcileDelivery(record, run, $);
            };
            const swept = await sweepMergedPullRequests({ scopes, state, options, run, logger, delivery: run === runLinkGh ? delivery : undefined });
            const { results: _results, errors: _errors, ...persisted } = swept;
            await saveSweeperState(statePath, persisted);
            return swept;
          },
          { lockPath: `${statePath}.lock`, timeoutMs: lockTimeoutMs }
        );
      } catch (error) {
        await logger(`Merged-PR sweeper failed: ${error.message}`, { level: 'warning' });
        return null;
      } finally {
        running = null;
      }
    })();
    return running;
  };
  const timer = setTimer(runOnce, intervalMs);
  timer?.unref?.();
  runOnce();
  return { stop: () => clearTimer(timer), runOnce };
}
