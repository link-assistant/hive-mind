/** Preview dependency reporting settings and issue text without GitHub writes. */
import { resolveFixDependencyReporting } from '../src/lib/cli/fix/report-dependencies.mjs';
import { buildUpdateDependenciesIssueBody } from '../src/lib/cli/fix/update-dependencies.mjs';

const reportDependenciesIssues = resolveFixDependencyReporting(process.argv.slice(2));
console.log(
  buildUpdateDependenciesIssueBody({
    repository: { fullName: 'owner/repo', url: 'https://github.com/owner/repo' },
    defaultBranch: 'main',
    languages: { JavaScript: 100 },
    files: ['package.json'],
    reportDependenciesIssues,
  })
);
