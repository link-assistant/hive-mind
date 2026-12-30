import { confirmedResult } from '../../runtime/exec-receipt.mjs';
import { commentUrlFor, parseCloudUrl } from '../../git-hosting/hosts.mjs';
import { routeRunner } from '../../git-hosting/routing.mjs';
import { conversationPath } from '../../git-hosting/context.mjs';
import { isGitHubRetryWrapped, wrapRunnerWithTransientRetry } from '../operation-retry.mjs';

// A zero exit with interrupted pagination or an API diagnostic cannot
// establish absence. Accept both command-stream and ordinary spawn output.
export function recoveryOutput(result) {
  if (!confirmedResult(result) || result.code !== 0 || result.signal || result.killed || result.stderr?.toString().trim()) return null;
  const out = result.stdout;
  if (typeof out !== 'string' && !Buffer.isBuffer(out) && typeof out?.read !== 'function') return null;
  return out.toString().trim();
}

export const publishRecoveryNotice = ({ runCommand, canEdit, comment, target, pullRequestUrl, bodyFile }) => {
  // A tracked create is retried by the durable outbox after a receipt lookup.
  const once = isGitHubRetryWrapped(runCommand) ? runCommand.raw : runCommand;
  const run = !canEdit ? routeRunner(once) : wrapRunnerWithTransientRetry(runCommand);
  // github-retry-ok: the outbox retries tracked creates only after checking the previous receipt.
  return run('gh', canEdit ? ['api', conversationPath(comment[1], comment[2], comment[4], comment[3] === 'pull' ? 'pull' : 'issue', comment[5]), '--method', 'PATCH', '--input', bodyFile, '--jq', '.html_url'] : [target?.[3] === 'issues' ? 'issue' : 'pr', 'comment', pullRequestUrl, '--body-file', bodyFile]);
};

// A lost POST reply is ambiguous. Reconcile our own receipt before retrying
// creation, including across process restarts. A different author can copy it.
export async function findRecoveryComment(runCommand, target, receipt) {
  if (!/^[0-9a-f-]{36}$/.test(receipt) || !target) throw new Error('Invalid recovery receipt');
  const run = wrapRunnerWithTransientRetry(runCommand);
  const bitbucket = parseCloudUrl(target[0])?.provider === 'bitbucket';
  const field = bitbucket ? 'uuid' : 'id';
  const user = await run('gh', ['api', 'user', '--jq', '.' + field]);
  const id = recoveryOutput(user);
  if (!id || !(bitbucket ? /^\{[a-f0-9-]{36}\}$/i : /^[1-9]\d*$/).test(id)) throw new Error('Cannot verify recovery author');
  const query = '.[] | select(.user.' + field + ' == ' + (bitbucket ? JSON.stringify(id) : id) + ' and (.body | contains("<!-- hive-receipt ' + receipt + ' -->"))) | .id';
  const matches = await run('gh', ['api', conversationPath(target[1], target[2], target[4], target[3] === 'pull' ? 'pull' : 'issue'), '--paginate', '--jq', query]);
  const existing = recoveryOutput(matches);
  if (existing === null) throw new Error('Recovery receipt lookup unavailable');
  if (!existing) return null;
  if (!/^[1-9]\d*$/.test(existing)) throw new Error('Ambiguous recovery receipt');
  return commentUrlFor(target[0], existing);
}
