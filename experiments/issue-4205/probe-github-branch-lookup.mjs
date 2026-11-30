#!/usr/bin/env node
// Read-only probe against the two incident issues. Requires authenticated gh.
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listIssueBranches, listIssueBranchPullRequests, listOpenIssuePullRequests, selectIssueBranch } from '../../src/solve.issue-branch.lib.mjs';

const repository = 'link-assistant/hive-mind';
const cacheDir = await mkdtemp(join(tmpdir(), 'hive-issue-4205-probe-'));
const requests = [];
const $ =
  () =>
  (parts, ...values) => {
    const args = parts.flatMap((part, i) => [...part.trim().split(/\s+/).filter(Boolean), ...(i < values.length ? [values[i]] : [])]);
    const { status, stdout, stderr } = spawnSync(args[0], args.slice(1), { encoding: 'utf8' });
    requests.push({ endpoint: args[2], conditional: args.includes('--header'), status: Number(stdout?.match(/^HTTP\/\S+ (\d+)/)?.[1]) || null });
    return { code: status, stdout, stderr };
  };

try {
  const results = [];
  for (const issueNumber of [4169, 4190]) {
    const branches = await listIssueBranches({ $, repository, issueNumber, cacheDir });
    const revalidated = await listIssueBranches({ $, repository, issueNumber, cacheDir });
    const openPullRequests = await listOpenIssuePullRequests({ $, repository, issueNumber });
    const getHistory = branch => listIssueBranchPullRequests({ $, repository, headRepository: repository, branch });
    const selection = await selectIssueBranch({ issueNumber, headRepository: repository, branches: revalidated, openPullRequests, getHistory });
    results.push({ issueNumber, branches, revalidated, selection, requests: requests.splice(0) });
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  await rm(cacheDir, { recursive: true, force: true });
}
