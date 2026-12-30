import { validPath } from '../../git-hosting/hosts.mjs';
import { currentHost } from '../../git-hosting/context.mjs';
import { reportAutomationStop } from '../../automation/automation-stop-reporting.mjs';
import { resolveCommentAuthorLogins } from '../solve/session-comments.mjs';
import { isPrepareOnly } from '../../formal-ai/index.mjs';

export const FORK_FIELDS = 'headRepositoryOwner,headRepository,isCrossRepository,maintainerCanModify,author';
export const OUTSIDE_FORK_NOTE = 'This pull request comes from an outside contributor. Review all changes for security vulnerabilities, threats and suspicious behavior, and fix any problems you find.';

export function withForkSecurityNote(argv, feedbackLines) {
  if (!argv.outsideFork || feedbackLines?.includes(OUTSIDE_FORK_NOTE)) return feedbackLines;
  return [...(feedbackLines || []), OUTSIDE_FORK_NOTE];
}

export function isForkHead(data, owner, repo) {
  const login = data?.headRepositoryOwner?.login;
  const name = data?.headRepository?.name;
  return data?.isCrossRepository === true || (typeof login === 'string' && login.toLowerCase() !== owner.toLowerCase()) || (typeof name === 'string' && name.toLowerCase() !== repo.toLowerCase());
}

function accessNotice({ owner, viewer, contributor, author, denied }) {
  const host = currentHost();
  if (host.name !== 'github') {
    const action = host.name === 'bitbucket' ? 'Check the worker’s repository permissions in the source workspace.' : 'Check project membership or allow collaboration on the merge request.';
    return `## 🛑 Automation stopped because fork access needs manual action

${host.displayName} did not confirm write access to the source branch. ${action} Review changes and pipeline definitions before granting access. You can also push the reviewed changes yourself.`;
  }
  const upstream = viewer && viewer !== owner && !viewer.endsWith('[bot]') ? `@${owner} @${viewer}` : `@${owner}`;
  const fork = author && author !== contributor ? `@${contributor} @${author}` : `@${contributor}`;
  return `## 🛑 Automation stopped because fork access needs manual action

${fork} (fork) and ${upstream} (upstream), ${denied ? 'maintainer edits are disabled' : 'GitHub did not confirm maintainer edits'}. The solver cannot count on pushing fixes to this PR. Retrying could repeat failed sessions without changing the branch.

- **Fork maintainer** — Enable **Allow edits by maintainers** in the PR sidebar if you trust the upstream maintainers, then rerun solve. With Actions this can let maintainers change workflows and access fork secrets or other branches. Alternatively, push reviewed fixes yourself or grant direct access.
- **Repository maintainer** — Review the full diff, dependencies and workflows for vulnerabilities, malicious code, credential theft and suspicious behavior before running anything with privileges. You can close the PR or apply reviewed changes on a writable branch and open a replacement PR.
- **Last resort** — A maintainer with sufficient privileges can force merge manually or explicitly run \`solve <PR-URL> --unsafe-forced-auto-merge\`. This can bypass review and CI/security checks, expose secrets, ship vulnerabilities or break builds and releases. Monitor the merged branch, fix CI/CD errors immediately after merge and revert unsafe changes.`;
}

// The private-upstream exception controls where we clone. It cannot grant
// permission to update a contributor's PR head. Never turn a failed probe into
// a positive decision, even if posting the notice also fails.
export async function guardForkSession({ owner, repo, prNumber, argv, data, $, log, safeExit, reportStop = reportAutomationStop }) {
  if (isPrepareOnly(argv) || !prNumber) return true;
  const stop = async message => {
    await log(message, { level: 'warning' });
    await safeExit(1, message, { skipPreExit: true });
    return false;
  };
  const contributor = data?.headRepositoryOwner?.login;
  const project = data?.headRepository?.name;
  if (!validPath(contributor) || (currentHost().name !== 'gitlab' && contributor.includes('/')) || !validPath(project) || project.includes('/') || data.error != null || (data.errors != null && (!Array.isArray(data.errors) || data.errors.length))) return stop(`Cannot verify the PR head repository. Check ${currentHost().displayName} access and retry.`);
  if (!isForkHead(data, owner, repo)) return true;

  const [viewer] = argv.outsideFork ? [argv.forkViewer] : (await resolveCommentAuthorLogins({ $, log })) || [];
  // Bitbucket account nicknames and workspace slugs are separate identities.
  const ownFork = currentHost().name !== 'bitbucket' && viewer?.toLowerCase() === contributor.toLowerCase();
  await log(`Fork PR #${prNumber}: owner=${contributor}, ownFork=${ownFork}, maintainerCanModify=${data.maintainerCanModify ?? 'unknown'}`, { verbose: true });
  if (ownFork && data.headRepositoryOwner?.login && data.headRepository) return true;
  if (data.maintainerCanModify === true && data.headRepository) {
    argv.outsideFork = true;
    argv.forkViewer = viewer;
    return true;
  }
  const body = accessNotice({ owner, viewer, contributor, author: data.author?.login, denied: data.maintainerCanModify === false });
  await reportStop({ $, owner, repo, targetNumber: prNumber, reason: 'fork_edits_blocked', body, signature: body.split('\n')[0], noticeAuthor: viewer, verbose: argv.verbose, log });
  return stop(`Cannot update fork PR #${prNumber}. Manual action required before starting a working session.`);
}

export async function recheckForkSession({ argv, owner, repo, prNumber, $, log, safeExit, githubLib, reportStop }) {
  if (!argv.outsideFork) return true;
  githubLib ??= await import('../index.mjs');
  safeExit ??= (await import('../../runtime/exit-handler.mjs')).safeExit;
  const result = await githubLib.ghPrView({ owner, repo, prNumber, jsonFields: FORK_FIELDS });
  return guardForkSession({ owner, repo, prNumber, argv, $, log, safeExit, data: result.code === 0 ? result.data : null, reportStop });
}
