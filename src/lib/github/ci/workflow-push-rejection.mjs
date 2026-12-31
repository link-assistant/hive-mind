import { stripSessionLogPrefix } from '../../runtime/child-exit.mjs';
import { completeGitOutput } from '../../git/verified-output.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
/**
 * Issue #3332: GitHub rejects a whole push that creates or updates
 * `.github/workflows/*` when the credential has no `workflows` permission
 * (GitHub App, Actions token) or `workflow` scope (OAuth, personal token).
 *
 * A task that has to ship a workflow then never reaches the branch, however
 * correct it is, and the run used to look like a model failure. solve and the
 * e2e harness share this detection, so the cause is reported as the
 * credential problem it is, with the fix a maintainer has to make.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/3332
 */

import { postTrackedComment, WORKFLOW_PUSH_REJECTED_MARKER } from '../comments/tool-comments.mjs';

const WORKFLOW_PUSH_REJECTION = /^[ \t]*(?:remote:[ \t]*(?:error:[ \t]*)?|(?:![ \t]*)?\[remote rejected\][ \t]+\S+[ \t]+->[ \t]+\S+[ \t]+\(|!\t\S+:\S+\t\[remote rejected\] \()?refusing to allow an? (GitHub App|OAuth App|Personal Access Token|integration) to create or update workflow `?([^`\s)\\"]+)`? without `?workflows?`? (?:permission|scope)/gim;

// Read one layer of tool output. Recursing into printed source, quoted
// transcripts or the command itself can turn a fixture into a permission alert.
function* diagnosticOutput(raw) {
  const line = stripSessionLogPrefix(raw).replace(/^\[STD(?:OUT|ERR)\]\s*/i, '');
  if (!line.startsWith('{')) {
    yield line;
    return;
  }
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (event.item?.type === 'command_execution') yield event.item.aggregated_output;
  if (event.part?.type === 'tool') {
    const state = event.part.state;
    yield state?.error?.message ?? state?.error;
    yield state?.output ?? state?.metadata?.output;
  }
  yield event.toolUseResult?.stderr;
  yield event.toolUseResult?.stdout;
  yield event.stderr;
  yield event.stdout;
  const blocks = Array.isArray(event.message?.content) ? event.message.content : [event];
  for (const block of blocks) {
    if (block?.type !== 'tool_result') continue;
    yield block.output;
    yield block.error?.message ?? block.error;
    if (Array.isArray(block.content)) {
      for (const part of block.content) yield part?.text;
    } else yield block.content;
  }
}

/**
 * Every workflow GitHub refused, in log order and without repeats.
 *
 * @param {string} logText a solve log (plain or tool JSON)
 * @returns {Array<{workflow: string, credential: string}>}
 */
export const detectWorkflowPushRejections = logText => {
  const seen = new Map();
  const text = String(logText ?? '');
  // Avoid splitting multi-megabyte solve logs or parsing unrelated events.
  let end = -1;
  for (const { index } of text.matchAll(/refusing to allow /gi)) {
    if (index < end) continue;
    const start = text.lastIndexOf('\n', index) + 1;
    end = text.indexOf('\n', index);
    if (end === -1) end = text.length;
    for (const output of diagnosticOutput(text.slice(start, end))) {
      if (typeof output !== 'string') continue;
      for (const [, credential, workflow] of output.matchAll(WORKFLOW_PUSH_REJECTION)) {
        if (!seen.has(workflow)) seen.set(workflow, { workflow, credential });
      }
    }
  }
  return [...seen.values()];
};

/**
 * The first rejection that the branch never recovered from: a workflow that
 * a later push (with another credential, or by a person) did deliver is no
 * longer missing. Without `files` every rejection is unresolved.
 *
 * @param {string} logText
 * @param {{files?: (string[]|null)}} [options] paths on the pull request
 * @returns {{workflow: string, credential: string}|null}
 */
export const detectWorkflowPushRejection = (logText, { files = null } = {}) => detectWorkflowPushRejections(logText).find(rejection => !files?.includes(rejection.workflow)) ?? null;

/** What a maintainer must change, by credential kind. */
export const describeWorkflowPermissionFix = credential => (/GitHub App|integration/i.test(credential) ? 'grant the GitHub App "Workflows: read and write" (the default Actions GITHUB_TOKEN can never push workflows)' : 'give the token the `workflow` scope (`gh auth refresh -s workflow`)');

export const buildWorkflowPushRejectedComment = ({ workflow, credential }) => [`⚠️ **${WORKFLOW_PUSH_REJECTED_MARKER}**`, '', `GitHub refused a push from this run because the ${credential} credential may not create or update \`${workflow}\` without the workflows permission. The current PR file list omits this workflow. Check the branch before retrying.`, '', `To restore workflow access, ${describeWorkflowPermissionFix(credential)}. Then rerun the solver or push the workflow yourself.`].join('\n');

/**
 * Report an unrecovered workflow push rejection on the pull request.
 *
 * Best-effort: a failure to read the files or post the comment is logged and
 * never fails the run.
 *
 * @returns {Promise<{workflow: string, credential: string}|null>}
 */
export const reportWorkflowPushRejection = async ({ owner, repo, prNumber, logText, $, log = async () => {} }) => {
  if (currentHost().name !== 'github' || !detectWorkflowPushRejections(logText).length) return null;
  let files = null;
  try {
    const result = await $({ mirror: false, capture: true, signal: AbortSignal.timeout(60_000) })`gh api repos/${owner}/${repo}/pulls/${prNumber}/files --paginate --jq ${'.[].filename'}`;
    if (completeGitOutput(result)) files = (result.stdout ?? '').toString().split('\n').filter(Boolean);
  } catch {
    files = null;
  }
  const rejection = detectWorkflowPushRejection(logText, { files });
  if (!rejection) return null;
  if (!files) {
    await log(`⚠️ ${WORKFLOW_PUSH_REJECTED_MARKER}: delivery after rejection is unverified. Check the PR files before retrying.`, { level: 'warning' });
    return rejection;
  }
  await log(`\n⚠️  ${WORKFLOW_PUSH_REJECTED_MARKER}: the ${rejection.credential} credential cannot create or update ${rejection.workflow}; ${describeWorkflowPermissionFix(rejection.credential)}`, { level: 'warning' });
  try {
    const { ok, stderr } = (await postTrackedComment({ $, owner, repo, targetNumber: prNumber, body: buildWorkflowPushRejectedComment(rejection) })) || {};
    if (!ok) await log(`  ⚠️  Could not post the workflow push notice: ${diagnoseFailure('Workflow notice', { stderr }).message}`, { level: 'warning' });
  } catch (error) {
    await log(`  ⚠️  Could not post the workflow push notice: ${diagnoseFailure('Workflow notice', error).message}`, { level: 'warning' });
  }
  return rejection;
};

export default { buildWorkflowPushRejectedComment, describeWorkflowPermissionFix, detectWorkflowPushRejection, detectWorkflowPushRejections, reportWorkflowPushRejection };
