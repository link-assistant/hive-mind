/**
 * Structural checks for GitHub Actions workflow files.
 *
 * Why this exists (issue #2082, finding F6):
 *   A job without `timeout-minutes` inherits GitHub's 360-minute default, so a
 *   hung job burns six hours of runner time and then reports as a generic
 *   failure. docs/CI-CD-BEST-PRACTICES.md requires an explicit timeout on every
 *   job, but nothing enforced it and 21 of 25 jobs had none.
 *
 *   No off-the-shelf linter covers this: zizmorcore/zizmor#1023 and
 *   rhysd/actionlint#49 are both open. Hence this check.
 *
 * Use the direct yaml dependency. A different indentation, inline mapping
 * or quoted key must not hide a job, and syntax errors must fail the check.
 */
import { isMap, LineCounter, parseDocument } from 'yaml';

function workflow(source) {
  const lineCounter = new LineCounter();
  const document = parseDocument(source, { lineCounter });
  if (document.errors.length) throw document.errors[0];
  return { document, lineCounter };
}

/**
 * A job declared in a workflow file.
 * @typedef {object} WorkflowJob
 * @property {string} name
 * @property {number} line 1-indexed line where the job is declared.
 * @property {number|null} timeoutMinutes
 * @property {boolean} reusable Whether the job calls a reusable workflow.
 * @property {string} condition The job-level `if:` expression, flattened to one line.
 */

/**
 * List the jobs declared in a workflow document.
 *
 * @param {string} yaml
 * @returns {WorkflowJob[]}
 */
export function findJobs(yaml) {
  const { document, lineCounter } = workflow(yaml);
  const jobs = document.get('jobs');
  if (!isMap(jobs) || !jobs.items.length) throw new Error('Workflow must define jobs');
  return jobs.items.map(({ key, value }) => {
    if (!isMap(value)) throw new Error('Expected job mapping at line ' + lineCounter.linePos(key.range[0]).line);
    const timeout = value.get('timeout-minutes');
    const uses = value.get('uses');
    return {
      name: String(key.value),
      line: lineCounter.linePos(key.range[0]).line,
      timeoutMinutes: Number.isSafeInteger(timeout) && timeout > 0 ? timeout : null,
      reusable: typeof uses === 'string' && Boolean(uses.trim()),
      condition: String(value.get('if') ?? '')
        .trim()
        .replace(/\s+/g, ' '),
    };
  });
}

/**
 * Jobs that must declare `timeout-minutes` but do not.
 *
 * Jobs that call a reusable workflow are exempt: GitHub does not support
 * `timeout-minutes` on them, so the timeout has to live in the called workflow.
 * Reporting those would trade a false negative for a false positive.
 *
 * @param {string} yaml
 * @returns {WorkflowJob[]}
 */
export function findJobsMissingTimeout(yaml) {
  return findJobs(yaml).filter(job => !job.reusable && job.timeoutMinutes === null);
}

/**
 * Jobs whose `if:` uses `always()` (issue #2082, finding F13).
 *
 * `always()` is true even when the run has been cancelled, so a job guarded by
 * it keeps going after a cancellation instead of stopping. release.yml already
 * documents this at the top of the file — "Docker jobs use !cancelled() instead
 * of always() ... Using always() prevents workflow cancellation entirely", from
 * the issue #1274 and #1278 case studies — but the rule was applied only to the
 * Docker jobs and nothing enforced it elsewhere.
 *
 * `!cancelled()` expresses the actual intent in every case here: run regardless
 * of whether the dependencies succeeded, but not after a cancellation.
 *
 * @param {string} yaml
 * @returns {WorkflowJob[]}
 */
export function findJobsUsingAlways(yaml) {
  return findJobs(yaml).filter(job => /\balways\s*\(\s*\)/i.test(job.condition));
}

/**
 * Check the workflow-level `concurrency:` policy (issue #2082, finding F14).
 *
 * Cancelling an in-progress run on the release branch can interrupt a release
 * between `npm publish` and the `git push` of the version bump, leaving the
 * registry ahead of the repository. Superseded pull-request runs, by contrast,
 * should be cancelled — nothing is published from them and the runners are
 * better spent elsewhere.
 *
 * @param {string} yaml
 * @param {string} [releaseBranch]
 * @returns {{hasConcurrency: boolean, cancelInProgress: string|null, cancelsReleaseBranch: boolean}}
 */
export function inspectConcurrency(yaml, releaseBranch = 'main') {
  const { document } = workflow(yaml);
  const policy = document.get('concurrency');
  if (policy === undefined) return { hasConcurrency: false, cancelInProgress: null, cancelsReleaseBranch: false };
  const cancel = isMap(policy) ? policy.get('cancel-in-progress') : undefined;
  const cancelInProgress = cancel == null ? null : String(cancel).trim();

  // `== 'refs/heads/main'` cancels the release branch; `!=` cancels everything else.
  const cancelsReleaseBranch = cancelInProgress === 'true' || new RegExp(`==\\s*'refs/heads/${releaseBranch}'`).test(cancelInProgress || '');

  return { hasConcurrency: true, cancelInProgress, cancelsReleaseBranch };
}
