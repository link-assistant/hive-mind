import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ghWithRateLimitRetry } from '../rate-limit.mjs';
import { isHead } from '../../sessions/worker-progress.mjs';
const execute = promisify(execFile);
const repository = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;

function status(runs, sha) {
  if (!Array.isArray(runs) || runs.some(item => item?.head_sha !== sha || !Number.isSafeInteger(item.id) || item.id <= 0) || new Set(runs.map(item => item.id)).size !== runs.length) return;
  if (!runs.length) return 'none';
  if (runs.some(item => !['queued', 'waiting', 'pending', 'requested', 'in_progress', 'completed'].includes(item.status))) return;
  if (runs.some(item => item.status !== 'completed')) return 'running';
  if (runs.some(item => ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(item.conclusion))) return 'failure';
  if (runs.some(item => item.conclusion === 'cancelled')) return 'cancelled';
  return runs.every(item => item.conclusion === 'success') ? 'success' : 'completed';
}

// Read only the PR associated with this checkout. Never use a cached
// remote-tracking ref as evidence that GitHub received a commit.
export async function openWorkerGit({ tempDir, branchName, owner, repo, prNumber, prUrl }, signal, readApi) {
  const slug = owner + '/' + repo;
  if (!tempDir || !branchName || !repository.test(slug) || !/^[1-9]\d*$/.test(prNumber) || (prUrl && prUrl !== 'https://github.com/' + slug + '/pull/' + prNumber)) return null;
  const run = async (file, args) => (await execute(file, args, { cwd: tempDir, timeout: 10000, signal, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GH_PROMPT_DISABLED: '1' } })).stdout.trim();
  const git = (...args) => run('git', args);
  // A rate limit is sampled again by the next tick. Never keep a finishing
  // tool alive until the GitHub quota resets.
  const api = readApi || (async path => ghWithRateLimitRetry(async () => JSON.parse(await run('gh', ['api', '--hostname', 'github.com', 'repos/' + slug + '/' + path])), { signal, label: 'worker evidence', maxAttempts: 1, transientMaxAttempts: 2, networkRetryBudgetMs: 15000 }));
  const origin = async () => /^(?:https:\/\/(?:[^/]*@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(await git('remote', 'get-url', 'origin'))?.[1]?.toLowerCase();
  const source = await origin();
  if (!source || (await git('rev-parse', '--show-prefix')) || (await git('branch', '--show-current')) !== branchName) return null;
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
      if ((await origin()) !== source || (await git('branch', '--show-current')) !== branchName) return result;
      const local = await git('rev-parse', 'HEAD');
      if (!isHead(local)) return result;
      result.local = local;
      result.localCount = await count(base, local);
      const pull = await api('pulls/' + prNumber);
      if (String(pull?.number) !== String(prNumber) || pull.head?.ref !== branchName || pull.head?.repo?.full_name?.toLowerCase() !== source || !isHead(pull.head.sha)) return result;
      const pushed = pull.head.sha;
      result.pushed = pushed;
      result.pushedCount = await count(base, pushed);
      result.ahead = await count(pushed, local);
      if (result.ahead > 0) {
        await git('update-ref', 'refs/hive-mind/retained/' + local, local);
        result.pinned = true;
      }
      if (runId) {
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
