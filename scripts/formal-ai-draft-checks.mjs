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
 * @see scripts/lib/formal-ai-draft-checks.mjs
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { allRunsCompleted, commitStatusForRun, MAX_CONSECUTIVE_POLL_FAILURES, missingRunStatus, recordPollFailure, selectDispatchedRuns, statusKey, unfinishedRunStatus } from './lib/formal-ai-draft-checks.mjs';
import { ghApi } from '../src/lib/github/automation/actions.mjs';

const env = process.env;
const repository = env.GITHUB_REPOSITORY;
const ref = (env.CHECKS_REF || '').trim();
if (!ref) throw new Error('formal-ai-draft-checks needs CHECKS_REF, the draft head branch');
const workflows = (env.CHECKS_WORKFLOWS || 'release.yml security.yml links.yml workflows.yml').split(/[\s,]+/).filter(Boolean);
const deadlineMinutes = Number(env.CHECKS_DEADLINE_MINUTES || 200);
const deadline = Date.now() + deadlineMinutes * 60_000;
const POLL_MS = 30_000;

const { sha } = await ghApi(`repos/${repository}/commits/${encodeURIComponent(ref)}`);
console.log(`Reporting ${workflows.join(', ')} on ${ref} (${sha})`);

const posted = new Map();
const post = async status => {
  if (posted.get(status.context) === statusKey(status)) return;
  await ghApi(`repos/${repository}/statuses/${sha}`, { method: 'POST', body: status });
  posted.set(status.context, statusKey(status));
  console.log(`${status.context}: ${status.state} (${status.description})`);
};

let selected = selectDispatchedRuns([], { sha, workflows });
let failedPolls = 0;
for (;;) {
  let response;
  try {
    response = await ghApi(`repos/${repository}/actions/runs?head_sha=${sha}&event=workflow_dispatch&per_page=100`);
    failedPolls = 0;
  } catch (error) {
    // Issue #4149: a missed progress read is retried on the next poll.
    failedPolls = recordPollFailure(failedPolls, error);
    console.log(
      `::warning title=Checks poll failed::Poll ${failedPolls}/${MAX_CONSECUTIVE_POLL_FAILURES} failed, retrying in ${POLL_MS / 1000}s: ${
        String(error?.stderr || error?.message || error)
          .trim()
          .split('\n')[0]
      }`
    );
  }
  if (response) {
    selected = selectDispatchedRuns(response.workflow_runs || [], { sha, workflows });
    for (const entry of selected) if (entry.run) await post(commitStatusForRun(entry));
    if (allRunsCompleted(selected)) break;
  }
  if (Date.now() >= deadline) break;
  await sleep(POLL_MS);
}

for (const { workflow, run } of selected) {
  if (!run) await post(missingRunStatus(workflow, `No dispatched ${workflow} run appeared for this commit`));
  else if (run.status !== 'completed') await post(unfinishedRunStatus({ workflow, run }, deadlineMinutes));
}
