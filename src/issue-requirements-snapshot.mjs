#!/usr/bin/env node
/** Print a fresh requirements report template (issue #2406) without inventing completion evidence. */
import { validItemNumber } from './lib/git-hosting/hosts.mjs';
import { fetchRequirementsSnapshot } from './lib/github/issues/completion.mjs';
import { createRequirementsReportTemplate, formatRequirementsReport } from './lib/github/issues/issue-requirements.mjs';

const [repository, issueNumber, prNumber] = process.argv.slice(2);
if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '') || !validItemNumber(issueNumber) || !validItemNumber(prNumber)) {
  console.error('Usage: node issue-requirements-snapshot.mjs OWNER/REPO ISSUE_NUMBER PR_NUMBER');
  process.exitCode = 1;
} else {
  try {
    const [owner, repo] = repository.split('/');
    const { headSha, issues, linkBlocker } = await fetchRequirementsSnapshot({ owner, repo, issueNumber: Number(issueNumber), prNumber: Number(prNumber) });
    if (linkBlocker) console.error(`Warning: ${linkBlocker.message} ${linkBlocker.details.join('; ')}`);
    console.log(formatRequirementsReport(createRequirementsReportTemplate({ headSha, issues })));
  } catch (error) {
    console.error(`Cannot prepare requirements report: ${error.message}`);
    process.exitCode = 1;
  }
}
