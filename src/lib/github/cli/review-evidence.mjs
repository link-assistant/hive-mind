import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { reviews } from '../../git-hosting/api.mjs';
import { parseUrl } from '../../git-hosting/urls.mjs';

const identity = (provider, user) => (provider.bb ? user?.uuid : user?.id);

async function verifyHead(provider, target, head) {
  const row = await provider.getPullRequest(target);
  if (!/^[a-f\d]{40}$/i.test(head) || row.headRefOid !== head || row.number !== Number(target.number)) throw new Error('Cannot verify review head. Check the PR before retrying.');
}

export async function baseline(provider, target, head) {
  const actor = identity(provider, await provider.getCurrentUser());
  if (!actor) throw new Error('Cannot identify reviewer');
  await verifyHead(provider, target, head);
  return { actor, head, marker: '<!-- hive-review ' + head + ' ' + randomUUID() + ' -->' };
}

export async function submitted(provider, target, { actor, head, marker }) {
  // GitLab and Bitbucket publish the summary as a separate note. This
  // confirms the summary only, never the approval or merge status.
  const github = provider.name === 'github';
  const records = github ? await reviews(provider, target) : await provider.comments(target);
  const matches = records.filter(row => Number.isSafeInteger(row.id) && row.id > 0 && identity(provider, row.user) === actor && row.body?.includes(marker) && row.body.replace(marker, '').trim() && Number.isFinite(Date.parse(github ? row.submitted_at : row.created_at)) && (!github || (row.commit_id === head && ['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'].includes(row.state))));
  if (matches.length !== 1) throw new Error('Review submission unconfirmed. Inspect the conversation before retrying.');
  await verifyHead(provider, target, head);
}

export async function approved(provider, target, head) {
  if (!/^[a-f\d]{40}$/i.test(head)) throw new Error('Missing review head');
  const decisions = new Map();
  for (const row of await reviews(provider, target)) {
    const actor = identity(provider, row.user);
    if (!actor || !['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'].includes(row.state)) throw new Error('Incomplete review status');
    if (row.state === 'COMMENTED' || row.state === 'PENDING') continue;
    if (provider.name === 'github') {
      if (!row.commit_id) throw new Error('Missing review commit');
      if (row.commit_id !== head) continue;
    }
    decisions.set(actor, row.state);
  }
  return [...decisions.values()].includes('APPROVED');
}

async function projects(provider, owner, scope) {
  if (provider.name !== 'github') return provider.listProjects(owner);
  if (scope === 'organization') return provider.client.list('orgs/' + owner + '/repos');
  if ((await provider.getCurrentUser()).login?.toLowerCase() === owner.toLowerCase()) return provider.client.list('user/repos?affiliation=owner');
  return provider.listProjects(owner);
}

export async function discover(provider, owner, repo, argv, scope) {
  const results = [];
  for (const project of repo ? [{ owner: { login: owner }, name: repo }] : await projects(provider, owner, scope)) {
    const projectOwner = project.owner.login;
    if (!projectOwner || !project.name) throw new Error('Incomplete review repository');
    const prs = await provider.listPullRequests({ owner: projectOwner, repo: project.name, label: argv.allPrs ? undefined : argv.reviewLabel, requirePullLinks: true });
    for (const pr of prs) {
      // GitHub lists all open pulls even with a labels query parameter.
      if (provider.name === 'github' && !argv.allPrs && !pr.labels.some(label => label.name.toLowerCase() === argv.reviewLabel.toLowerCase())) continue;
      const parsed = parseUrl(pr.url);
      if (!parsed.valid || parsed.type !== 'pull' || (parsed.provider || 'github') !== provider.name || Number(parsed.number) !== pr.number || parsed.owner.toLowerCase() !== projectOwner.toLowerCase() || parsed.repo.toLowerCase() !== project.name.toLowerCase()) throw new Error('Unexpected pull request in review queue');
      results.push(pr);
    }
  }
  return results;
}

export function runReviewer(url, argv, launch = spawn) {
  const script = fileURLToPath(new URL('../../../cli/review.mjs', import.meta.url));
  const args = [script, url, '--model', argv.model, '--focus', argv.focus];
  if (argv.autoApprove) args.push('--approve');
  return new Promise((resolve, reject) => {
    const child = launch(process.execPath, args, { stdio: argv.verbose ? 'inherit' : ['inherit', 'ignore', 'inherit'] });
    child.once('error', reject);
    child.once('close', (code, signal) => (code === 0 && !signal ? resolve() : reject(new Error('review.mjs failed (' + (signal ?? code ?? 'missing exit') + '). Inspect the review log before retrying.'))));
  });
}
