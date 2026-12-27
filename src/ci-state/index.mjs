/**
 * Shared CI-state analysis and decisions (issue #4258).
 *
 * - lib/states.mjs: one classification of checks and workflow runs
 *   (passed / failed / approval / cancelled / stale / pending / queued) and the
 *   out-of-band run filter;
 * - lib/filter-pattern.mjs + lib/workflow-triggers.mjs: would a pull request
 *   start a workflow (YAML `on:` with branch, path, type and fork rules);
 * - lib/actions-availability.mjs: is GitHub Actions enabled for a repository;
 * - lib/decision.mjs: the terminal stops (`actions_disabled`,
 *   `ci_approval_required`) and their messages;
 * - lib/pull-request-ci.mjs: the I/O wrapper that combines the above for a PR.
 */

export * from './lib/states.mjs';
export * from './lib/filter-pattern.mjs';
export * from './lib/workflow-triggers.mjs';
export * from '../lib/github/ci/actions-availability.mjs';
export * from './lib/decision.mjs';
export * from './lib/pull-request-ci.mjs';
