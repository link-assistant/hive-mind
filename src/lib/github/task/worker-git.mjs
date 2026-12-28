import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ghWithRateLimitRetry } from '../rate-limit.mjs';
import { isHead } from '../../sessions/worker-progress.mjs';
const execute = promisify(execFile);
import { GitHostingProvider } from '../../git-hosting/provider.mjs';
import { runs } from '../../git-hosting/checks.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
import { buildUrl, hosts, parseCloudUrl, validPath } from '../../git-hosting/hosts.mjs';
import { remoteRepositoryPath } from '../../git-hosting/push-repository.mjs';

function status(runs, sha, provider = 'github') {
  const validId = id => (provider === 'bitbucket' ? /^\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\}$/i.test(id) : Number.isSafeInteger(id) && id > 0);
  if (!Array.isArray(runs) || runs.some(item => item?.head_sha !== sha || !validId(item.id)) || new Set(runs.map(item => item.id)).size !== runs.length) return;
  if (!runs.length) return 'none';
  if (runs.some(item => !['queued', 'waiting', 'pending', 'requested', 'in_progress', 'completed'].includes(item.status))) return;
  if (runs.some(item => item.status !== 'completed')) return 'running';
  if (runs.some(item => ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(item.conclusion))) return 'failure';
  if (runs.some(item => item.conclusion === 'cancelled')) return 'cancelled';
  if (runs.every(item => item.conclusion === 'skipped')) return 'skipped';
  if (runs.some(item => !item.conclusion)) return;
  return runs.every(item => item.conclusion === 'success') ? 'success' : 'completed';
}

// Read only the PR associated with this checkout. Never use a cached
// remote-tracking ref as evidence that the server received a commit.
export async function openWorkerGit({ tempDir, branchName, owner, repo, prNumber, prUrl, hostingProvider }, signal, readApi) {
  const slug = owner + '/' + repo;
  if (!tempDir) return null;
  const host = hosts[parseCloudUrl(prUrl)?.provider] ?? currentHost();
  const target = { owner, repo, number: prNumber, type: 'pull', provider: host.name };
  const valid = validPath(owner) && validPath(repo) && !repo.includes('/') && (host.name === 'gitlab' || !owner.includes('/')) && /^[1-9]\d*$/.test(prNumber) && Number.isSafeInteger(Number(prNumber)) && (!prUrl || prUrl === buildUrl(target));
  const native = host.name === 'github' ? null : (hostingProvider ?? new GitHostingProvider(host.name, { signal }));
  const run = async (file, args) => (await execute(file, args, { cwd: tempDir, timeout: 10000, signal, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GH_PROMPT_DISABLED: '1' } })).stdout.trim();
  const git = (...args) => run('git', args);
  // A rate limit is sampled again by the next tick. Never keep a finishing
  // tool alive until the GitHub quota resets.
  const api = readApi || (async path => ghWithRateLimitRetry(async () => JSON.parse(await run('gh', ['api', '--hostname', 'github.com', 'repos/' + slug + '/' + path])), { signal, label: 'worker evidence', maxAttempts: 1, transientMaxAttempts: 2, networkRetryBudgetMs: 15000 }));
  const origin = async () => remoteRepositoryPath(await git('remote', 'get-url', 'origin'), host)?.toLowerCase();
  const source = valid && (await origin().catch(() => null));
  branchName ??= await git('branch', '--show-current');
  if ((await git('rev-parse', '--show-prefix')) || (await git('branch', '--show-current')) !== branchName) return null;
  const base = await git('rev-parse', 'HEAD');
  if (!isHead(base)) return null;
  const count = async (from, to) => {
    if (from === to) return 0;
    try {
      await git('merge-base', '--is-ancestor', from, to);
      return Number(await git('rev-list', '--first-parent', '--count', from + '..' + to));
    } catch {
      return undefined;
    }
  };
  return async runId => {
    const result = {};
    try {
      if ((await git('branch', '--show-current')) !== branchName) return result;
      const local = await git('rev-parse', 'HEAD');
      if (!isHead(local)) return result;
      result.local = local;
      result.localCount = await count(base, local);
      if (!source || !validPath(source) || (await origin()) !== source) return result;
      const pull = native ? await native.getPullRequest(target) : await api('pulls/' + prNumber);
      if (native?.bb && !pull.source?.repository?.full_name) return result;
      if (native?.gl && (!pull.source_project_id || !pull.target_project_id || (pull.source_project_id !== pull.target_project_id && (pull.sourceProject?.id !== pull.source_project_id || !pull.sourceProject?.path_with_namespace)))) return result;
      if (String(pull?.number) !== String(prNumber) || pull.head?.ref !== branchName || pull.head?.repo?.full_name?.toLowerCase() !== source || !isHead(pull.head.sha)) return result;
      const pushed = pull.head.sha;
      result.pushed = pushed;
      result.pushedCount = await count(base, pushed);
      result.ahead = await count(pushed, local);
      if (result.ahead > 0) {
        await git('update-ref', 'refs/hive-mind/retained/' + local, local);
        result.pinned = true;
      }
      if (native) {
        const path = pull.head.repo.full_name.split('/');
        const project = path.pop();
        const pipelines = await runs(native, { owner: path.join('/'), repo: project }, { sha: pushed, branch: branchName });
        result.ci = status(pipelines, pushed, host.name);
      } else if (runId) {
        const run = await api('actions/runs/' + runId);
        if (run.id === runId && run.head_sha === pushed) {
          result.run = runId;
          result.ci = status([run], pushed);
        }
      } else {
        const page = await api('actions/runs?head_sha=' + pushed + '&per_page=100');
        if (page?.total_count === page?.workflow_runs?.length) result.ci = status(page.workflow_runs, pushed);
      }
    } catch {
      /* Keep independently verified fields. A later tick retries reads. */
    }
    return result;
  };
}
