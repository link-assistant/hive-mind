#!/usr/bin/env node
/**
 * Post each check run the draft workflow dispatched as a commit status on the
 * draft's head SHA, and keep it current until every run has finished.
 *
 * Env: GITHUB_REPOSITORY, GH_TOKEN, CHECKS_REF (the head branch),
 * CHECKS_WORKFLOWS (the dispatched workflow files),
 * CHECKS_DEADLINE_MINUTES (how long to follow the runs, default 200; a run
 * still unfinished then gets an `error` status, never a pending one).
 *
 * @see ../formal-ai-draft-checks.mjs
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { publishCheckStatus, allRunsCompleted, commitStatusForRun, MAX_CONSECUTIVE_POLL_FAILURES, missingRunStatus, recordPollFailure, selectDispatchedRuns, statusKey, unfinishedRunStatus } from '../formal-ai-draft-checks.mjs';
import { ALLOWED_CHECK_WORKFLOWS } from '../dispatch-checks.mjs';
import { ghApi, ghList } from '../actions.mjs';

const env = process.env;
const repository = env.GITHUB_REPOSITORY;
const ref = (env.CHECKS_REF || '').trim();
if (!ref) throw new Error('formal-ai-draft-checks needs CHECKS_REF, the draft head branch');
const workflows = (env.CHECKS_WORKFLOWS || 'release.yml security.yml links.yml workflows.yml').split(/[\s,]+/).filter(Boolean);
const deadlineMinutes = Number(env.CHECKS_DEADLINE_MINUTES || 200);
const deadline = Date.now() + deadlineMinutes * 60_000;
const POLL_MS = 30_000;

const receipt = env.CHECKS_RECEIPT ? JSON.parse(env.CHECKS_RECEIPT) : null;
if (!workflows.length || !workflows.every(name => ALLOWED_CHECK_WORKFLOWS.includes(name)) || !(deadlineMinutes > 0 && Number.isFinite(deadline))) throw new Error('Invalid checks reporter configuration');
if (env.GITHUB_ACTIONS === 'true' && !receipt) throw new Error('Missing original dispatch receipt');
if (receipt && (receipt.ref !== ref || !workflows.every(name => Number.isSafeInteger(receipt.runs?.[name]?.started) && typeof receipt.runs[name].url === 'string'))) throw new Error('Incomplete dispatch receipt');
const sha = receipt ? receipt.sha : (await ghApi(`repos/${repository}/commits/${encodeURIComponent(ref)}`)).sha;
if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error('Missing checks revision');
console.log(`Reporting ${workflows.join(', ')} on ${ref} (${sha})`);

const posted = new Map();
const post = async status => {
  if (posted.get(status.context) === statusKey(status)) return;
  await publishCheckStatus({ status, sha, repository, api: ghApi, list: ghList });
  posted.set(status.context, statusKey(status));
  console.log(`${status.context}: ${status.state} (${status.description})`);
};

let selected = selectDispatchedRuns([], { sha, workflows });
let failedPolls = 0;
let pollError;
for (;;) {
  let response;
  try {
    response = await ghList(`repos/${repository}/actions/runs?head_sha=${sha}&event=workflow_dispatch&per_page=100`, 'workflow_runs');
    failedPolls = 0;
  } catch (error) {
    // Issue #4149: a missed progress read is retried on the next poll.
    try {
      if (/HTTP (?:400|401|403|404|422)\b/u.test(error?.stderr || error?.message)) throw error;
      failedPolls = recordPollFailure(failedPolls, error);
    } catch {
      pollError = new Error('Could not verify the dispatched checks inventory');
      break;
    }
    console.log(`::warning title=Checks poll failed::Poll ${failedPolls}/${MAX_CONSECUTIVE_POLL_FAILURES} failed, retrying in ${POLL_MS / 1000}s`);
  }
  if (response) {
    selected = selectDispatchedRuns(response, { sha, workflows, repository, ref, receipt: receipt?.runs });
    for (const entry of selected) if (entry.run) await post(commitStatusForRun(entry));
    if (allRunsCompleted(selected)) break;
  }
  if (Date.now() >= deadline) break;
  await sleep(Math.min(POLL_MS, deadline - Date.now()));
}

for (const { workflow, run } of selected) {
  if (pollError && run?.status !== 'completed') await post(missingRunStatus(workflow, pollError.message));
  else if (!run) await post(missingRunStatus(workflow, `No dispatched ${workflow} run appeared for this commit`));
  else if (run.status !== 'completed') await post(unfinishedRunStatus({ workflow, run }, deadlineMinutes));
}
if (pollError) throw pollError;
