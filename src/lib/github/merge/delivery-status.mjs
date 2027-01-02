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
export async function readDelivery({ owner, repo, sha, branch, requirePipeline }, run) {
  const project = owner + '/' + repo;
  const actions = 'repos/' + project + '/actions/runs';
  const runs = await completeList(run, actions + '?event=push&head_sha=' + sha + '&branch=' + encodeURIComponent(branch) + '&per_page=100', 'workflow_runs');
  // Only require this project's workflow contract on repositories using it.
  const required = requirePipeline ?? (project.toLowerCase() === 'link-assistant/hive-mind' && branch === 'main');
  const checks = [];
  const releases = [];
  const pipeline = [];
  for (const row of runs) {
    if (row.repository?.full_name?.toLowerCase() !== project.toLowerCase() || row.event !== 'push' || row.head_sha !== sha || row.head_branch !== branch) throw new Error('Unexpected workflow identity');
    checks.push({ id: row.id, state: classify(row) });
    if (row.path === '.github/workflows/release.yml') {
      const jobs = await completeList(run, actions + '/' + row.id + '/jobs?per_page=100', 'jobs');
      const gates = jobs.filter(job => job.name === 'Pipeline Status');
      if (required && gates.length !== 1) pipeline.push(row.status === 'completed' ? 'unverified' : 'pending');
      if (required && classify(row) === 'skipped') pipeline.push('unverified');
      for (const job of jobs) {
        if (job.run_id !== row.id || job.head_sha !== sha || job.run_attempt !== row.run_attempt) throw new Error('Unexpected job identity');
        if (job.name === 'Pipeline Status') pipeline.push(required && classify(job) === 'skipped' ? 'unverified' : classify(job));
        if (/^(?:Release|Instant Release|Docker Publish(?: DinD)?(?: Instant)? \((?:Merge|linux\/(?:amd|arm)64)\)|Sentry Source Maps \/ Upload source maps|Helm Release(?: \(Instant\))?)$/u.test(job.name)) releases.push({ name: job.name, state: classify(job) });
        if (['Release', 'Instant Release'].includes(job.name) && Array.isArray(job.steps)) {
          for (const step of job.steps) {
            if (['Publish to npm', 'Create GitHub Release', 'Format GitHub release notes'].includes(step?.name)) releases.push({ name: step.name, state: classify(step) });
          }
        }
      }
    }
  }
  if (required && !pipeline.length) pipeline.push('pending');
  return { checks, ci: outcome([...checks.map(check => check.state), ...pipeline]), pipeline, releases };
}

// A release on a separate version commit, or a deployment for a different
// revision, cannot be attributed to this merge from the workflow name alone.
const query = `query($owner:String!, $repo:String!, $sha:GitObjectID!, $endCursor:String) {
  repository(owner:$owner, name:$repo) {
    nameWithOwner
    latestRelease { databaseId publishedAt isDraft tagCommit { oid } }
    object(oid:$sha) {
      ... on Commit {
        oid
        deployments(first:100, after:$endCursor) {
          pageInfo { hasNextPage endCursor }
          totalCount
          nodes { databaseId commit { oid } latestStatus { state } }
        }
      }
    }
  }
}`;
const deploymentStates = new Map([
  ['SUCCESS', 'delivered'],
  ['ERROR', 'failed'],
  ['FAILURE', 'failed'],
  ['INACTIVE', 'inactive'],
  ['IN_PROGRESS', 'pending'],
  ['QUEUED', 'pending'],
  ['PENDING', 'pending'],
]);
const validId = id => Number.isSafeInteger(id) && id > 0;

export async function readReceipts({ owner, repo, sha }, run) {
  const pages = await ghJson(run, ['api', 'graphql', '--paginate', '--slurp', '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-f', 'sha=' + sha]);
  const deployments = [];
  const incomplete = () => new Error('Incomplete release or deployment receipts');
  if (!Array.isArray(pages) || !pages.length) throw incomplete();
  const release = pages[0]?.data?.repository?.latestRelease;
  for (const [index, page] of pages.entries()) {
    const repository = page?.data?.repository;
    const batch = repository?.object?.deployments;
    const morePages = index + 1 < pages.length;
    if (page?.errors || page?.error || repository?.nameWithOwner?.toLowerCase() !== (owner + '/' + repo).toLowerCase() || repository.object?.oid !== sha || repository.latestRelease?.databaseId !== release?.databaseId || !Array.isArray(batch?.nodes) || batch.pageInfo?.hasNextPage !== morePages) throw incomplete();
    for (const row of batch.nodes) {
      if (!validId(row?.databaseId) || row.commit?.oid !== sha) throw incomplete();
      const state = deploymentStates.get(row.latestStatus?.state) ?? 'unverified';
      deployments.push({ id: row.databaseId, state });
    }
  }
  if (new Set(deployments.map(row => row.id)).size !== deployments.length || pages.some(page => page.data.repository.object.deployments.totalCount !== deployments.length)) throw incomplete();
  const publication = release?.isDraft === false && validId(release.databaseId) && Number.isFinite(Date.parse(release.publishedAt)) && release.tagCommit?.oid === sha ? release.databaseId : null;
  return { publication, deployments };
}

export function deliverySection(record) {
  const { owner, repo, sha, closure, checks, ci, pipeline, releases } = record;
  const links = checks.map(check => '[' + check.id + ' ' + check.state + '](https://github.com/' + owner + '/' + repo + '/actions/runs/' + check.id + ')');
  const jobs = releases.map(job => job.name + ' ' + job.state);
  const published = record.publication ? 'GitHub release published (ID ' + record.publication + '). Other channels unverified' : 'Publication unverified';
  const deployments = record.deployments?.map(row => row.id + ' ' + row.state).join(', ');
  return [marker, '### After merge', '', '- Merge commit `' + sha + '`', '- Linked issues ' + closure, '- Requirements unverified. Check the acceptance evidence even if the issues closed.', '- Post-merge CI ' + ci + (links.length ? ' (' + links.join(', ') + ')' : ''), ...(pipeline.length ? ['- Pipeline Status ' + outcome(pipeline)] : []), ...(jobs.length ? ['- Release jobs — ' + jobs.join(', ')] : []), '- ' + published, deployments ? '- GitHub deployments ' + deployments : '- Deployment unverified', end].join('\n');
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
    try {
      const receipts = await readReceipts(record, run);
      // The latest release advances. Preserve a previous exact-SHA receipt.
      record.publication = receipts.publication ?? record.publication ?? null;
      record.deployments = receipts.deployments;
      record.receiptsVerified = true;
    } catch {
      // Missing deployment permissions must not hide a failed push run.
      record.receiptsVerified = false;
      record.deployments = null;
    }
    return row.body.slice(0, start) + deliverySection(record) + row.body.slice(stop + end.length);
  };
  return reconcileNotice(postTrackedComment, { $, owner, repo, targetNumber }, { matches, replace });
}
