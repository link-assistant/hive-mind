/**
 * GitHub-backed dependency-update issue generation for
 * `/fix --update-all-dependencies` and `/task --update-all-dependencies`
 * (issue #2184).
 *
 * The counterpart of `lib/cli/fix/ci-cd-issue.mjs`: it collects the repository's
 * languages, default branch, latest commit and committed file list, then hands
 * them to the pure builders in `lib/cli/fix/update-dependencies.mjs`.
 *
 * Before any of that it merges every open Dependabot pull request without
 * waiting for its CI/CD (issue #3413), so the issue describes the repository
 * after those merges and tells the solver to fix whatever they broke.
 */

import { fixProgressLogLine } from './progress.mjs';
import { UPDATE_DEPENDENCIES_ISSUE_LABELS, UPDATE_DEPENDENCIES_ISSUE_TYPE, buildUpdateDependenciesIssueBody, buildUpdateDependenciesIssueTitle, mapRepositoryToEcosystems } from './update-dependencies.mjs';
import { detectLanguages, getDefaultBranch, getLatestCommit, getRepositoryFiles, runCommand } from '../../github/fix/github.mjs';
import { createOrReuseTaskIssue } from '../../github/task/issue-creation.mjs';
import { getVersion } from '../../version/index.mjs';
import { DEPENDABOT_WAIT_TIMEOUT_MS, mergeDependabotPullRequests } from '../../github/fix/dependabot-merge.mjs';

// Issue #4061: the body names the hive-mind version, so an issue written by an
// outdated deployment is recognisable. A failure to read it never blocks /fix.
async function readToolVersion() {
  try {
    return (await getVersion()) || null;
  } catch {
    return null;
  }
}

/**
 * `mergeDependabotPrs` (default on) merges the open Dependabot pull requests
 * first; with `dryRun` they are only listed. A caller that already merged them
 * can pass the result as `dependabot` instead. `dependabotWaitTimeoutMs`
 * bounds the wait for Dependabot rebases and required checks (issue #4061).
 */
export async function prepareUpdateDependenciesIssue({ signal, repository, run = runCommand, warn = message => console.warn(message), log = null, reportDependenciesIssues = true, mergeDependabotPrs = true, dependabotWaitTimeoutMs = DEPENDABOT_WAIT_TIMEOUT_MS, dryRun = false, verbose = false, onDependabot = null, dependabot = null }) {
  // Issue #3413: merge before reading the default branch, so the latest commit
  // and the manifest inventory already include Dependabot's updates.
  const onProgress = event => log?.(fixProgressLogLine(event));
  if (mergeDependabotPrs && !dependabot) onProgress({ phase: 'dependabot-discovery' });
  const dependabotResult = dependabot || (mergeDependabotPrs ? await mergeDependabotPullRequests({ signal, onProgress, repository, run, warn, log, dryRun, verbose, waitTimeoutMs: dependabotWaitTimeoutMs }) : { enabled: false, dryRun: Boolean(dryRun), method: null, listingError: null, pullRequests: [] });
  if (!dependabot) await onDependabot?.(dependabotResult);
  onProgress({ phase: 'dependency-scan', remaining: dependabotResult.pullRequests.filter(pr => pr.outcome?.endsWith('requested') || pr.outcome === 'waiting-for-checks').length });
  const [languages, defaultBranch] = await Promise.all([detectLanguages(repository, run, warn), getDefaultBranch(repository, run, warn)]);
  const commit = await getLatestCommit(repository, defaultBranch, run, warn);
  const { files, truncated } = await getRepositoryFiles(repository, defaultBranch, run, warn);

  const toolVersion = await readToolVersion();

  const { detected } = mapRepositoryToEcosystems({ languages, files });
  if (typeof log === 'function') {
    log(`ℹ️  Detected ${detected.length} dependency ecosystem(s) across ${files.length} file(s)${truncated ? ' (file listing truncated by GitHub)' : ''}.`);
  }

  return {
    repository,
    defaultBranch,
    commit,
    languages,
    files,
    filesTruncated: truncated,
    ecosystems: detected,
    dependabot: dependabotResult,
    title: buildUpdateDependenciesIssueTitle(),
    body: buildUpdateDependenciesIssueBody({ repository, defaultBranch, commit, languages, files, filesTruncated: truncated, reportDependenciesIssues, dependabot: dependabotResult, toolVersion }),
  };
}

export async function createUpdateDependenciesIssue({ repository, prepared = null, run = runCommand, log = null, warn = message => console.warn(message), reportDependenciesIssues = true, mergeDependabotPrs = true, dependabotWaitTimeoutMs = DEPENDABOT_WAIT_TIMEOUT_MS, verbose = false }) {
  const issueDraft = prepared || (await prepareUpdateDependenciesIssue({ repository, run, warn, log, reportDependenciesIssues, mergeDependabotPrs, dependabotWaitTimeoutMs, verbose }));
  // Issue #3684: a repeated run refreshes the open issue of an earlier run.
  log?.(fixProgressLogLine({ phase: 'issue-creation' }));
  const issue = await createOrReuseTaskIssue({
    repository,
    title: issueDraft.title,
    body: issueDraft.body,
    issueType: UPDATE_DEPENDENCIES_ISSUE_TYPE,
    labels: [...UPDATE_DEPENDENCIES_ISSUE_LABELS],
    run,
    log,
    verbose,
  });
  return { ...issue, prepared: issueDraft };
}
