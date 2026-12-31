/**
 * Keep push CI on the last successful Dependabot merge per base (#4457).
 *
 * A [skip ci] commit has no run ID to restart if a later merge fails. Cancel
 * the push runs instead, remembering exactly which attempts we stopped. A
 * successful gh exit can mean "queued", so use the merged PR's SHA, never
 * its test merge, its head, or a moving branch tip.
 */
import { cancellationJournal } from './dependabot-journal.mjs';
import { networkFailure } from '../../network/policy.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { commandOutput, getRunsForCommit, runCommand } from './github.mjs';

const ACTIVE = new Set(['requested', 'queued', 'waiting', 'pending', 'in_progress']);
const SETTLE_POLLS = 16;
const journals = new WeakMap();
export async function recoverDependabotCi(options, ciJournal) {
  if (options.result.dryRun) return;
  journals.set(options.result, ciJournal);
  // Reconcile even when listing open PRs fails or returns an empty page.
  await withDependabotCi([], { ...options, recover: true }).next();
}

export async function* withDependabotCi(entries, { repository, run, result, say, warn = say, verbose, sleep = interruptibleDelay, recover = false }) {
  const journal = await cancellationJournal(repository.fullName, result.dryRun ? ':memory:' : journals.get(result));
  const api = (path, ...args) => commandOutput(run, 'gh', ['api', 'repos/' + repository.fullName + '/' + path, ...args]);
  const trace = message => {
    if (verbose) say('   [VERBOSE] ' + message);
  };
  const warning = (entry, message) => {
    entry.ciWarning = true;
    warn('⚠️  Dependabot #' + entry.number + ' CI/CD: ' + message);
  };

  async function confirm(entry) {
    try {
      const path = 'pulls/' + entry.number;
      let pull = JSON.parse(await api(path));
      // The first read can still see the pre-merge test commit.
      if (pull.merged === false || (pull.merged && !pull.merge_commit_sha)) {
        await sleep(1000);
        pull = JSON.parse(await api(path));
      }
      if (pull.merged === false) {
        entry.outcome = 'merge-queued';
        entry.error = 'GitHub has not completed the merge. Check the merge queue.';
      }
      if (pull.merged === true && pull.base?.ref === entry.baseRefName && pull.head?.sha === entry.headRefOid && /^[0-9a-f]{40}$/i.test(pull.merge_commit_sha)) {
        trace('#' + entry.number + ' merged into ' + entry.baseRefName + ' at ' + pull.merge_commit_sha);
        return { sha: pull.merge_commit_sha, mergedAt: pull.merged_at, latest: true, cancelled: [], restarted: [] };
      }
      warning(entry, 'Could not confirm the merge on the expected base. Leaving previous CI/CD enabled.');
    } catch (error) {
      warning(entry, diagnoseFailure('Read merge commit', error).message);
    }
    return null;
  }

  // A workflow name cannot establish which checks its jobs will publish.
  // On protected bases even a queued job may be required. Keep it running
  // unless the branch read positively establishes absence of protection.
  const optional = new Map();
  async function canCancel(entry) {
    const branch = entry.baseRefName;
    if (!optional.has(branch)) {
      let allowed = false;
      try {
        const metadata = JSON.parse(await api('branches/' + encodeURIComponent(branch)));
        allowed = metadata.name === branch && metadata.protected === false;
        if (!allowed) warning(entry, 'Branch protected or protection unknown. Keeping push workflows enabled.');
      } catch (error) {
        warning(entry, diagnoseFailure('Read branch protection', error).message);
      }
      optional.set(branch, allowed);
    }
    return optional.get(branch);
  }
  async function cancel(entry) {
    if (!(await canCancel(entry))) return null;
    const ci = entry.mergeCi;
    let failed = false;
    const { runs, state } = await getRunsForCommit(repository, ci.sha, run, message => {
      failed = true;
      warning(entry, message);
    });
    if (failed) return null;
    if (state !== 'complete') {
      warning(entry, 'Push workflow history is ' + state + '. Leaving CI enabled.');
      return null;
    }
    const pushes = runs.filter(item => item.head_sha === ci.sha && item.head_branch === entry.baseRefName && item.event === 'push');
    trace('#' + entry.number + ' has ' + pushes.length + ' matching push run(s)');
    for (const item of pushes) {
      // Manual reruns belong to their initiator. Only supersede a retry
      // when this batch itself requested it in an earlier pass.
      if (item.run_attempt > 1 && !ci.restarted.some(previous => previous.id === item.id && previous.attempt + 1 === item.run_attempt)) continue;
      const sameAttempt = previous => previous.id === item.id && previous.attempt === item.run_attempt;
      if (!Number.isSafeInteger(item.id) || !Number.isSafeInteger(item.run_attempt) || item.run_attempt < 1 || !ACTIVE.has(item.status) || ci.cancelled.some(sameAttempt) || ci.unconfirmed?.some(sameAttempt)) continue;
      const attempt = { id: item.id, attempt: item.run_attempt };
      if (!(await journal.reserve(entry, attempt))) continue;
      try {
        await api('actions/runs/' + item.id + '/cancel', '-X', 'POST');
        await journal.move(attempt, 'cancelling', ci.latest ? 'owned' : 'superseded');
        ci.cancelled.push(attempt);
        say('   Requested cancellation of intermediate push run ' + item.id + ' for #' + entry.number);
      } catch (error) {
        // A later sweep can still see a stale active run. Without a receipt
        // neither repeat this POST nor claim ownership of a manual cancellation.
        const uncertain = networkFailure(error, { write: true, cli: true }).certainty === 'unknown';
        if (!uncertain) await journal.move(attempt, 'cancelling', 'refused');
        if (uncertain) (ci.unconfirmed ??= []).push({ id: item.id, attempt: item.run_attempt });
        const detail = diagnoseFailure('Cancel run ' + item.id, error).message;
        warning(entry, uncertain ? 'Cancellation unconfirmed. ' + detail : detail);
      }
    }
    return pushes.length;
  }

  // Cancellation is asynchronous. Poll only our own accepted requests on
  // the fallback commit, never wait for a build to pass or rerun a newer attempt.
  async function restore(entry) {
    const ci = entry.mergeCi;
    const pending = new Set([...ci.cancelled, ...(ci.unconfirmed || []).map(item => ({ ...item, state: 'cancelling' }))]);
    for (let poll = 0; pending.size && poll < SETTLE_POLLS; poll++) {
      if (poll) await sleep(1000);
      for (const item of pending) {
        const path = 'actions/runs/' + item.id;
        try {
          const state = JSON.parse(await api(path));
          if (state.id !== item.id || state.head_sha !== ci.sha || state.head_branch !== entry.baseRefName || state.event !== 'push') {
            warning(entry, 'Cannot verify the identity of run ' + item.id);
            pending.delete(item);
            continue;
          }
          const prior = item.state ?? 'owned';
          if (!Number.isSafeInteger(state.run_attempt) || state.run_attempt < item.attempt) {
            warning(entry, 'Cannot verify the attempt for run ' + item.id + '.');
            pending.delete(item);
            continue;
          }
          if (state.run_attempt > item.attempt || (state.status === 'completed' && state.conclusion && state.conclusion !== 'cancelled')) {
            await journal.move(item, prior, 'finished');
            pending.delete(item);
            continue;
          }
          if (prior !== 'owned') {
            warning(entry, 'Run ' + item.id + ' ' + prior + ' response unconfirmed. Verify ownership before another write.');
            pending.delete(item);
            continue;
          }
          if (state.status !== 'completed' || state.conclusion !== 'cancelled') continue;
          // Compare-and-set reserves the write even across competing processes.
          if (!(await journal.move(item, 'owned', 'rerunning'))) {
            pending.delete(item);
            continue;
          }
          try {
            await api(path + '/rerun', '-X', 'POST');
          } catch (error) {
            if (/HTTP (?:409|429)\b/.test(error.message) || networkFailure(error, { write: true, cli: true }).certainty !== 'unknown') await journal.move(item, 'rerunning', 'owned');
            throw error;
          }
          await journal.move(item, 'rerunning', 'restored');
          pending.delete(item);
          ci.restarted.push(item);
          say('   Restarted push run ' + item.id + ' for the last successful merge #' + entry.number);
        } catch (error) {
          // The write endpoint can still report a conflict just after the
          // read endpoint shows completion. Recheck the attempt before retrying.
          if (/HTTP 409/.test(error.message) && poll + 1 < SETTLE_POLLS) continue;
          warning(entry, diagnoseFailure('Restart run ' + item.id, error).message);
          pending.delete(item);
        }
      }
    }
    for (const item of pending) warning(entry, 'Run ' + item.id + ' still awaiting cancellation. Restoration remains pending in the cancellation journal.');
  }

  // One pass is the immediate batch, one polling sweep, or a reconciliation
  // at issue creation. Restore coverage before any long wait for Dependabot.
  const latest = new Map(result.pullRequests.filter(entry => entry.mergeCi?.latest).map(entry => [entry.baseRefName, entry]));
  const touched = new Set();
  const unlisted = [];
  try {
    if (recover) {
      for (const item of await journal.pending()) {
        const prior = { number: item.pr, baseRefName: item.branch, mergeCi: { sha: item.sha, cancelled: [item], restarted: [] } };
        await restore(prior);
      }
    }
    for (const [index, entry] of entries.entries()) {
      yield entry;
      if (entry.outcome !== 'merged' || !entry.baseRefName || (entries.length === 1 && result.pullRequests.length === 1)) continue;
      const branch = entry.baseRefName;
      const previous = latest.get(branch);
      const more = entries.slice(index + 1).some(candidate => !candidate.isDraft && candidate.baseRefName === branch);
      const ci = await confirm(entry);
      if (!ci) continue;
      entry.mergeCi = ci;
      // A PR observed as MERGED during reconciliation can predate our last merge.
      if (previous && previous.mergeCi.mergedAt > ci.mergedAt) {
        ci.latest = false;
        await cancel(entry);
        continue;
      }
      latest.set(branch, entry);
      touched.add(branch);
      if (previous) {
        previous.mergeCi.latest = false;
        await journal.supersede(previous);
      }
      if (more) await cancel(entry);
      // GitHub indexes Actions asynchronously. Sweep again after the next
      // merge, including any runs that appeared after a partial first page.
      if (previous && (await cancel(previous)) === 0) unlisted.push(previous);
    }
    // Share the indexing delay across the batch. Repositories without push
    // workflows should not pay a delay for every merge.
    if (unlisted.length) {
      await sleep(1000);
      for (const entry of unlisted) await cancel(entry);
    }
  } finally {
    try {
      for (const branch of touched) await restore(latest.get(branch));
    } finally {
      await journal.close();
    }
  }
}

// The issue and solve boundaries may be the last chance to reconcile a
// cancellation. A rerun acceptance alone does not establish green CI.
export async function settleDependabotCi({ repository, result, run = runCommand, log = console.log, sleep = interruptibleDelay, verbose = false }) {
  if (!result?.enabled || result.dryRun) return [];
  const latest = result.pullRequests.filter(entry => entry.mergeCi?.latest);
  if (!latest.length) return [];
  await recoverDependabotCi({ repository, result, run, say: log, warn: log, verbose, sleep }, journals.get(result));
  const evidence = [];
  for (const entry of latest) {
    const { sha } = entry.mergeCi;
    const branch = entry.baseRefName;
    const { runs, state } = await getRunsForCommit(repository, sha, run, log);
    const pushes = runs.filter(item => item.head_sha === sha && item.head_branch === branch && item.event === 'push');
    const status = state !== 'complete' || !pushes.length ? 'unverified' : pushes.some(item => item.status !== 'completed') ? 'pending' : pushes.every(item => item.conclusion === 'success') ? 'success' : 'not green';
    evidence.push({ branch, sha, status });
    log('Dependabot push CI/CD for ' + branch + ' at ' + sha + ': ' + status + ' (' + pushes.length + ' runs).');
  }
  return evidence;
}

export function describeMergeCi(entry) {
  const ci = entry.mergeCi;
  const notes = [];
  if (ci?.cancelled.length) notes.push('requested cancellation of ' + ci.cancelled.length + ' push run(s)');
  if (ci?.restarted.length) notes.push('requested a rerun of ' + ci.restarted.length + ' for the last successful merge');
  if (entry.ciWarning) notes.push('verify push CI/CD manually');
  return notes.length ? ' — ' + notes.join(', ') : '';
}
