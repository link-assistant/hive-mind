/** Token-free fixture isolation. Git trees are created without the host repo. */
import { appendFileSync } from 'node:fs';
import { ghApi, gh, listRecords } from '../actions.mjs';
import { isBranchDeletionRuleViolation } from './cleanup-task-fixtures.mjs';

// Credentials and a checkout alone never authorize a live fixture.
export function disposableTarget(env = process.env) {
  const target = env.HIVE_MIND_FIXTURE_REPOSITORY;
  if (env.ENABLE_REAL_GITHUB_E2E !== 'true' || !/^[a-z0-9-]+\/(?:hive-mind-e2e|test-feedback-lines)(?:-[a-z0-9-]+)?$/i.test(target ?? '') || target.toLowerCase() === env.GITHUB_REPOSITORY?.toLowerCase()) throw new Error('Live fixtures require ENABLE_REAL_GITHUB_E2E=true and an authorized disposable HIVE_MIND_FIXTURE_REPOSITORY');
  return target;
}

export function fixtureBranch({ kind = 'hello-world', runId, tool, model }) {
  const prefix = `e2e/${kind}/${runId}/${tool}`;
  if (typeof model !== 'string' || !/^e2e\/[a-z-]+\/[a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+$/.test(prefix) || !/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/.test(model) || `${tool}-${model}`.includes('..') || model.endsWith('.')) throw new Error('Invalid fixture branch components');
  // Keep the provider in the same ref segment. A literal plus is excluded from model IDs here.
  return `${prefix}-${model.replaceAll('/', '+')}`;
}

export async function createBranchFixture({ repository, baseBranch, readme, title, body, label = 'e2e-task', api = ghApi, runGh = gh, env = process.env, onResource = () => {} }) {
  if (repository !== disposableTarget(env) || !/^e2e\/(integration|hello-world)\/[a-zA-Z0-9-]+\/[a-zA-Z0-9._+-]+$/.test(baseBranch)) throw new Error('Unauthorized fixture destination');
  const resource = { repository, baseBranch, branches: [], tips: {} };
  const root = `repos/${repository}`;
  const blob = await api(`${root}/git/blobs`, { method: 'POST', body: { content: readme, encoding: 'utf-8' } });
  if (!/^[a-f0-9]{40}$/.test(blob?.sha)) throw new Error('Invalid fixture blob receipt');
  const tree = await api(`${root}/git/trees`, { method: 'POST', body: { tree: [{ path: 'README.md', mode: '100644', type: 'blob', sha: blob.sha }] } });
  if (!/^[a-f0-9]{40}$/.test(tree?.sha)) throw new Error('Invalid fixture tree receipt');
  const commit = await api(`${root}/git/commits`, { method: 'POST', body: { message: 'Initialize isolated task', tree: tree.sha, parents: [] } });
  if (!/^[a-f0-9]{40}$/.test(commit?.sha)) throw new Error('Invalid fixture commit receipt');
  const created = await api(`${root}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${baseBranch}`, sha: commit.sha } });
  if (created?.ref !== 'refs/heads/' + baseBranch || created.object?.sha !== commit.sha) throw new Error('Invalid fixture branch receipt');
  resource.tips[baseBranch] = commit.sha;
  resource.branches.push(baseBranch);
  onResource(resource);
  for (const name of [label, 'no-formal-ai-draft']) {
    try {
      await runGh(['label', 'create', name, '--repo', repository, '--description', 'Isolated automation fixture']);
    } catch (error) {
      // An existing label is sufficient. Never replace its metadata.
      const existing = await api(root + '/labels/' + encodeURIComponent(name)).catch(() => null);
      if (existing?.name !== name) throw error;
    }
  }
  const issue = await api(`${root}/issues`, { method: 'POST', body: { title, body, labels: [label, 'no-formal-ai-draft'] } });
  if (!Number.isSafeInteger(issue?.number) || issue.number < 1 || issue.html_url?.toLowerCase() !== 'https://github.com/' + repository.toLowerCase() + '/issues/' + issue.number || issue.pull_request) throw new Error('Invalid fixture issue receipt');
  Object.assign(resource, { issueNumber: issue.number, issueUrl: issue.html_url });
  onResource(resource);
  return resource;
}

// A 404 on a delete can also mean missing access. A successful paged read
// of matching refs distinguishes absence from an unreadable repository.
async function fixtureTip(api, root, branch) {
  const pages = await api(root + '/git/matching-refs/heads/' + branch, { method: 'GET', paginate: true });
  const prefix = 'refs/heads/' + branch;
  const refs = listRecords(pages);
  if (refs.some(row => !row.ref?.startsWith(prefix) || !/^[a-f0-9]{40}$/.test(row.object?.sha))) throw new Error('Invalid fixture reference inventory');
  const matches = refs.filter(row => row.ref === prefix);
  if (matches.length > 1) throw new Error('Duplicate fixture reference');
  return matches[0]?.object.sha;
}

async function removeFixtureRef(api, root, branch, expected) {
  if (!/^[a-f0-9]{40}$/.test(expected) || !/^[a-zA-Z0-9_+./-]+$/.test(branch) || branch.includes('..')) throw new Error('Unverified fixture branch');
  const current = await fixtureTip(api, root, branch);
  if (!current) return;
  if (current !== expected) throw new Error('Fixture branch changed before cleanup');
  let failure;
  try {
    await api(root + '/git/refs/heads/' + branch, { method: 'DELETE' });
  } catch (error) {
    failure = error;
  }
  if (await fixtureTip(api, root, branch)) throw failure ?? new Error('Fixture branch still exists after cleanup');
}

/** Every operation is attempted; deletion-rule retention is reported separately. */
export async function cleanupBranchFixture(resource, { api = ghApi, log = console.warn, summaryFile = process.env.GITHUB_STEP_SUMMARY } = {}) {
  const errors = [];
  const retainedBranches = [];
  const root = `repos/${resource.repository}`;
  const operations = [];
  if (resource.pullRequestNumber) operations.push([`${root}/pulls/${resource.pullRequestNumber}`, { method: 'PATCH', body: { state: 'closed' } }]);
  if (resource.issueNumber) operations.push([`${root}/issues/${resource.issueNumber}`, { method: 'PATCH', body: { state: 'closed' } }]);
  for (const branch of [...new Set(resource.branches || [])].reverse()) operations.push([`${root}/git/refs/heads/${branch}`, { method: 'DELETE' }]);
  for (const [endpoint, options] of operations) {
    try {
      if (options.method === 'DELETE') {
        const branch = endpoint.slice((root + '/git/refs/heads/').length);
        await removeFixtureRef(api, root, branch, resource.tips?.[branch]);
      } else {
        const receipt = await api(endpoint, options);
        if (receipt?.state !== 'closed' || receipt.number !== Number(endpoint.split('/').at(-1))) throw new Error('Unverified fixture closure');
      }
    } catch (error) {
      if (options.method === 'DELETE' && isBranchDeletionRuleViolation(error.message)) {
        const branch = endpoint.slice(`${root}/git/refs/heads/`.length);
        retainedBranches.push(branch);
        const message = `Fixture branch ${branch} retained by a repository rule that prohibits deletion. Removing it requires a ruleset exclusion, or a bypass for the cleanup token, that covers disposable branches; the scheduled cleanup deletes it once the rule allows it.`;
        log(`::warning::${message}`);
        if (summaryFile) appendFileSync(summaryFile, `${message}\n\n`);
        continue;
      }
      errors.push(`${endpoint}: ${error.message}`);
    }
  }
  return { errors, retainedBranches };
}
