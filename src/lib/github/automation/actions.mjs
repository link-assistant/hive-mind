import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyGitHubCommand } from '../operation-retry.mjs';
import { ghWithRateLimitRetry } from '../rate-limit.mjs';

const execFileAsync = promisify(execFile);
// Issue #4149: a read whose error reply lost its body ("unexpected end of JSON
// input") is retried like any other transient fault; a write is not (#2571).
export const gh = async (args, { transientMaxAttempts, beforeRateLimitRetry, maxAttempts } = {}) => {
  const operation = classifyGitHubCommand('gh', args);
  return (await ghWithRateLimitRetry(() => execFileAsync('gh', args, { timeout: 180_000, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }), { label: operation?.label, maxAttempts, transientMaxAttempts, beforeRateLimitRetry, retryTruncatedReply: operation?.readOnly === true })).stdout;
};
export const ghJson = async args => JSON.parse(await gh(args));

/** Structured API payloads never enter a shell or command line. */
export async function ghApi(endpoint, { method = 'GET', body, paginate = false, singleAttempt = false } = {}) {
  const args = ['api', endpoint, '--method', method];
  if (paginate) args.push('--paginate', '--slurp');
  let directory;
  try {
    if (body !== undefined) {
      directory = await mkdtemp(join(tmpdir(), 'hive-github-api-'));
      const file = join(directory, 'request.json');
      await writeFile(file, JSON.stringify(body));
      args.push('--input', file);
    }
    const output = await gh(args, singleAttempt ? { maxAttempts: 1, transientMaxAttempts: 1 } : {});
    return output.trim() ? JSON.parse(output) : null;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

// gh api --paginate --slurp wraps even an empty list in one page ([[]]).
// Missing pages or error objects cannot establish that nothing needs attention.
export function listRecords(pages, field) {
  if (!Array.isArray(pages) || !pages.length) throw new Error('Missing GitHub API pages');
  const rows = pages.flatMap(page => {
    const records = field ? page?.[field] : page;
    if (page?.message || page?.error || !Array.isArray(records) || records.some(record => !record || typeof record !== 'object' || Array.isArray(record))) throw new Error(`Invalid GitHub ${field ?? 'list'} page`);
    return records;
  });
  if (field === 'jobs' || field === 'workflow_runs') {
    const ids = new Set(rows.map(row => row.id));
    if (pages.some(page => page.total_count !== rows.length) || ids.size !== rows.length || rows.some(row => !Number.isSafeInteger(row.id) || row.id < 1)) throw new Error('Incomplete GitHub ' + field + ' inventory');
  }
  return rows;
}

export async function ghList(endpoint, field) {
  return listRecords(await ghApi(endpoint, { paginate: true }), field);
}
