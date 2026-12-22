#!/usr/bin/env node
/**
 * Close stale task fixtures before removing their owned branches.
 *
 * CLEANUP_DRY_RUN=true            print the mutations instead of making them
 * CLEANUP_MAX_AGE_HOURS=24        age at which a fixture is stale
 * CLEANUP_TIME_BUDGET_MINUTES=10  stop cleanly and leave the rest for the next
 *                                 run, well before the 15-minute job timeout
 *                                 (issue #4025)
 * CLEANUP_VERBOSE=true            log every API call and its duration
 * CLEANUP_REQUIRE_BRANCH_DELETION=true  fail if rulesets retain stale branches
 */
import { appendFileSync } from 'node:fs';
import { ghApi, ghList } from '../src/lib/github/automation/actions.mjs';
import { cleanupStaleFixtures } from '../src/lib/github/automation/fixtures/cleanup-task-fixtures.mjs';
const repository = process.env.GITHUB_REPOSITORY;
if (!repository) throw new Error('GITHUB_REPOSITORY is required');
const summaryFile = process.env.GITHUB_STEP_SUMMARY;
const budgetMinutes = Number(process.env.CLEANUP_TIME_BUDGET_MINUTES || 10);
const { errors } = await cleanupStaleFixtures({
  repository,
  api: ghApi,
  list: ghList,
  graphql: (query, variables) => ghApi('graphql', { method: 'POST', body: { query, variables } }),
  dryRun: process.env.CLEANUP_DRY_RUN === 'true',
  requireBranchDeletion: process.env.CLEANUP_REQUIRE_BRANCH_DELETION === 'true',
  maxAgeHours: Number(process.env.CLEANUP_MAX_AGE_HOURS || 24),
  deadline: Date.now() + budgetMinutes * 60_000,
  verbose: process.env.CLEANUP_VERBOSE === 'true',
  appendSummary: text => summaryFile && appendFileSync(summaryFile, text),
});
// Each known failure already has an Actions annotation. Unexpected errors still throw.
if (errors.length) process.exitCode = 1;
