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
import { ghApi } from '../actions.mjs';
import { fixtureList } from '../fixtures/pages.mjs';
import { cleanupStaleFixtures } from '../fixtures/cleanup-task-fixtures.mjs';
const repository = process.env.GITHUB_REPOSITORY;
if (!/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(repository ?? '')) throw new Error('Valid GITHUB_REPOSITORY is required');
const summaryFile = process.env.GITHUB_STEP_SUMMARY;
const budgetMinutes = Number(process.env.CLEANUP_TIME_BUDGET_MINUTES || 10);
const maxAgeHours = Number(process.env.CLEANUP_MAX_AGE_HOURS || 24);
if (!Number.isFinite(budgetMinutes) || budgetMinutes <= 0 || !Number.isFinite(Date.now() + budgetMinutes * 60_000) || (process.env.CLEANUP_MAX_AGE_HOURS && !process.env.CLEANUP_MAX_AGE_HOURS.trim())) throw new Error('Invalid cleanup time limits');
for (const flag of ['CLEANUP_DRY_RUN', 'CLEANUP_REQUIRE_BRANCH_DELETION']) {
  if (!['', 'true', 'false'].includes(process.env[flag] ?? '')) throw new Error('Invalid cleanup flag ' + flag);
}
const { errors } = await cleanupStaleFixtures({
  repository,
  api: ghApi,
  list: fixtureList,
  graphql: (query, variables) => ghApi('graphql', { method: 'POST', body: { query, variables } }),
  dryRun: process.env.CLEANUP_DRY_RUN === 'true',
  requireBranchDeletion: process.env.CLEANUP_REQUIRE_BRANCH_DELETION === 'true',
  maxAgeHours,
  deadline: Date.now() + budgetMinutes * 60_000,
  verbose: process.env.CLEANUP_VERBOSE === 'true',
  appendSummary: text => summaryFile && appendFileSync(summaryFile, text),
});
// Each known failure already has an Actions annotation. Unexpected errors still throw.
if (errors.length) process.exitCode = 1;
