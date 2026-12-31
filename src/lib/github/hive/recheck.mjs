import { withTarget } from '../../git-hosting/context.mjs';
import { log, cleanErrorMessage } from '../../../lib.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { ghJson, runLinkGh } from '../issues/issue-link-verification.mjs';
import { parseIssueRef } from './issue-relations.mjs';
import { batchCheckArchivedRepositories, batchCheckPullRequestsForIssues, verifiedPullCount } from '../batch.mjs';

// Discovery can be minutes old by the time a worker dequeues an issue.
// Unknown evidence leaves work eligible for the next polling iteration.
export async function recheckIssueConditions(issueUrl, argv, { run = runLinkGh, pulls = batchCheckPullRequestsForIssues, archives = batchCheckArchivedRepositories } = {}) {
  const ref = parseIssueRef(issueUrl);
  if (!ref) return { shouldProcess: false, defer: true, reason: 'Invalid issue URL' };
  const { owner, repo, number } = ref;
  return withTarget(ref.url, async () => {
    let phase = 'issue state';
    try {
      const issue = await ghJson(run, ['issue', 'view', String(number), '--repo', owner + '/' + repo, '--json', 'url,number,state']);
      if (issue?.error || issue?.number !== number || parseIssueRef(issue.url)?.key !== ref.key || !['OPEN', 'CLOSED'].includes(issue.state)) throw new Error('Missing or mismatched issue state');
      if (issue.state === 'CLOSED') return { shouldProcess: false, reason: 'Issue is now closed' };
      if (argv.skipIssuesWithPrs) {
        phase = 'linked pull requests';
        const info = (await pulls(owner, repo, [number], { excludeAncestorPullRequests: true }))[number];
        if (!verifiedPullCount(info)) throw new Error(info?.error || 'Incomplete pull request inventory');
        if (info.openPRCount > 0) return { shouldProcess: false, reason: 'Issue now has ' + info.openPRCount + ' open PR' + (info.openPRCount === 1 ? '' : 's'), pullRequests: info.linkedPRs };
      }
      phase = 'archive status';
      const archived = (await archives([{ owner, name: repo }]))[owner + '/' + repo];
      if (typeof archived !== 'boolean') throw new Error('Unknown repository archive status');
      if (archived) return { shouldProcess: false, reason: 'Repository is now archived' };
      await log('      ✅ All conditions passed, proceeding with processing', { verbose: true });
      return { shouldProcess: true };
    } catch (error) {
      const reason = 'Could not verify ' + phase + ' for ' + ref.url;
      await log(reason + ': ' + sanitizeCredentialText(error instanceof SyntaxError ? 'Invalid API JSON' : cleanErrorMessage(error)).slice(0, 500), { level: 'warning' });
      return { shouldProcess: false, defer: true, reason };
    }
  });
}
