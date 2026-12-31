import { ghJson } from '../issues/issue-link-verification.mjs';
import { postTrackedComment, AUTO_MERGED_MARKER } from '../comments/tool-comments.mjs';
import { marker, end, reconcileNotice } from './reconcile-notice.mjs';

function outcome(rows) {
  if (!rows.length) return 'pending';
  for (const state of ['failed', 'cancelled', 'unverified', 'pending']) if (rows.includes(state)) return state;
  return rows.every(state => state === 'skipped') ? 'skipped' : 'passed';
}

function classify(row) {
  if (row.status !== 'completed') return ['queued', 'in_progress', 'waiting', 'requested', 'pending'].includes(row.status) ? 'pending' : 'unverified';
  switch (row.conclusion) {
    case 'failure':
    case 'timed_out':
    case 'action_required':
    case 'startup_failure':
      return 'failed';
    case 'cancelled':
    case 'skipped':
      return row.conclusion;
    case 'success':
      return 'passed';
    default:
      return 'unverified';
  }
}

async function completeList(run, endpoint, key) {
  const pages = await ghJson(run, ['api', endpoint, '--paginate', '--slurp']);
  const rows = pages.flatMap(page => page[key]);
  if (!pages.length || pages.some(page => !Array.isArray(page[key]) || page.errors || page.error || page.total_count !== rows.length) || rows.some(row => !Number.isSafeInteger(row?.id) || row.id <= 0) || new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('Incomplete delivery history');
  return rows;
}

// A workflow conclusion is never a receipt for an actual publication or deployment.
export async function readDelivery({ owner, repo, sha, branch }, run) {
  const project = owner + '/' + repo;
  const actions = 'repos/' + project + '/actions/runs';
  const runs = await completeList(run, actions + '?event=push&head_sha=' + sha + '&branch=' + encodeURIComponent(branch) + '&per_page=100', 'workflow_runs');
  const checks = [];
  const releases = [];
  const pipeline = [];
  for (const row of runs) {
    if (row.repository?.full_name?.toLowerCase() !== project.toLowerCase() || row.event !== 'push' || row.head_sha !== sha || row.head_branch !== branch) throw new Error('Unexpected workflow identity');
    checks.push({ id: row.id, state: classify(row) });
    if (row.path === '.github/workflows/release.yml') {
      const jobs = await completeList(run, actions + '/' + row.id + '/jobs?per_page=100', 'jobs');
      for (const job of jobs) {
        if (job.run_id !== row.id || job.head_sha !== sha || job.run_attempt !== row.run_attempt) throw new Error('Unexpected job identity');
        if (job.name === 'Pipeline Status') pipeline.push(classify(job));
        if (/^(?:Release|Instant Release|Docker Publish(?: DinD)?(?: Instant)? \(Merge\)|Helm Release(?: \(Instant\))?)$/u.test(job.name)) releases.push({ name: job.name, state: classify(job) });
      }
    }
  }
  return { checks, ci: outcome([...checks.map(check => check.state), ...pipeline]), pipeline, releases };
}

export function deliverySection(record) {
  const { owner, repo, sha, closure, checks, ci, pipeline, releases } = record;
  const links = checks.map(check => '[' + check.id + ' ' + check.state + '](https://github.com/' + owner + '/' + repo + '/actions/runs/' + check.id + ')');
  const jobs = releases.map(job => job.name + ' ' + job.state);
  return [marker, '### After merge', '', '- Merge commit `' + sha + '`', '- Linked issues ' + closure, '- Requirements unverified. Check the acceptance evidence even if the issues closed.', '- Post-merge CI ' + ci + (links.length ? ' (' + links.join(', ') + ')' : ''), ...(pipeline.length ? ['- Pipeline Status ' + outcome(pipeline)] : []), ...(jobs.length ? ['- Release jobs — ' + jobs.join(', ')] : []), '- Publication unverified', '- Deployment unverified', end].join('\n');
}

// Only edit a generated section of the original notice. The comment is the
// durable receipt even when a worker exits after PATCH but before saving state.
export async function reconcileDelivery(record, run, $) {
  const { owner, repo, number: targetNumber } = record;
  const matches = row => (row.body.startsWith('## 🎉 ' + AUTO_MERGED_MARKER + '\n') || row.body.startsWith('<!-- hive-mind:merge-observed -->\n')) && row.body.includes(marker);
  const replace = async row => {
    const start = row.body.indexOf(marker);
    const stop = row.body.indexOf(end);
    if (start < 0 || stop < start || start !== row.body.lastIndexOf(marker) || stop !== row.body.lastIndexOf(end) || (record.commentId && record.commentId !== row.id)) throw new Error('Ambiguous delivery notice');
    record.commentId = row.id;
    Object.assign(record, await readDelivery(record, run));
    return row.body.slice(0, start) + deliverySection(record) + row.body.slice(stop + end.length);
  };
  return reconcileNotice(postTrackedComment, { $, owner, repo, targetNumber }, { matches, replace });
}
