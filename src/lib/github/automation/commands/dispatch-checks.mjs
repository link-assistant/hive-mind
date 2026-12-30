#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { ghApi, ghList } from '../actions.mjs';
import { ALLOWED_CHECK_WORKFLOWS, LOOKUP_ATTEMPTS, LOOKUP_INTERVAL_MS, dispatchRequestBody, dispatchedRunUrl, findDispatchedRun, missingRunWarning } from '../dispatch-checks.mjs';

if (process.env.TRIGGERS_WORKFLOWS === 'true') process.exit(0);
const ref = process.env.CHECKS_REF;
const repository = process.env.GITHUB_REPOSITORY;
// Verbose lookup output: DISPATCH_CHECKS_VERBOSE=true, or a re-run with debug logging.
const verbose = process.env.DISPATCH_CHECKS_VERBOSE === 'true' || process.env.RUNNER_DEBUG === '1';
if (!ref) throw new Error('dispatch-checks needs the pull request head branch');
const sha = (await ghApi(`repos/${repository}/commits/${encodeURIComponent(ref)}`)).sha;
const workflows = (process.env.CHECKS_WORKFLOWS || '').split(/[\s,]+/).filter(Boolean);
if (!/^[a-f0-9]{40}$/u.test(sha) || !workflows.length || new Set(workflows).size !== workflows.length) throw new Error('Cannot verify dispatch revision or workflow selection');
const receipt = { sha, ref, runs: {} };
const allowed = new Set(ALLOWED_CHECK_WORKFLOWS);
for (const workflow of workflows) if (!allowed.has(workflow)) throw new Error(`Unknown checks workflow: ${workflow}`);

// Issue #4149: the run comes from the dispatch response; the run listing is a
// fallback that GitHub may fill in minutes later, so a miss is not an error.
const lookUpRun = async (workflow, started) => {
  for (let attempt = 0; attempt < LOOKUP_ATTEMPTS; attempt++) {
    const runs = await ghList(`repos/${repository}/actions/runs?head_sha=${sha}&event=workflow_dispatch&per_page=100`, 'workflow_runs');
    const run = findDispatchedRun(runs, { workflow, sha, started, ref, repository });
    if (verbose) console.log(`${workflow}: lookup ${attempt + 1}/${LOOKUP_ATTEMPTS} saw ${runs.length} runs, match ${run?.html_url || 'none'}`);
    if (run) return run.html_url;
    await sleep(LOOKUP_INTERVAL_MS);
  }
  return '';
};

for (const workflow of workflows) {
  const started = Date.now() - 1000;
  let response;
  let uncertain = false;
  try {
    response = await ghApi(`repos/${repository}/actions/workflows/${workflow}/dispatches`, { method: 'POST', body: dispatchRequestBody(ref) });
  } catch (error) {
    if (/HTTP (?:400|401|403|404|422)\b/u.test(error?.stderr || error?.message)) throw new Error('GitHub rejected the checks dispatch for ' + workflow, { cause: error });
    uncertain = true;
  }
  const direct = dispatchedRunUrl(response, repository);
  if (verbose) console.log(`${workflow}: dispatch receipt ${direct || 'unconfirmed'}`);
  const url = direct || (await lookUpRun(workflow, started));
  if (!url && (uncertain || response !== null)) throw new Error('Cannot confirm dispatch of ' + workflow + '. Check workflow runs before retrying.');
  receipt.runs[workflow] = { started, url };
  if (!url) {
    console.log(missingRunWarning(workflow, sha));
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- Dispatched checks ${workflow} on \`${ref}\`; the run was not listed yet.\n`);
    continue;
  }
  console.log(`${workflow}: ${url}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- Dispatched checks [${workflow}](${url}) on \`${ref}\`.\n`);
}

if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `receipt=${JSON.stringify(receipt)}\n`);
