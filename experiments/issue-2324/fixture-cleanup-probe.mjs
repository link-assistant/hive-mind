// Reproduce CI's deletion-rule response through the production fixture cleanup.
// No GitHub calls or resource mutations; the input and work are finite.
import console from 'node:console';
import { cleanupBranchFixture } from '../../src/lib/github/automation/fixtures/task-fixture.mjs';

const result = await cleanupBranchFixture(
  { repository: 'fixture/task', pullRequestNumber: 2, issueNumber: 1, branches: ['e2e/integration/run/base', 'issue-1-solver'], tips: { 'e2e/integration/run/base': 'a'.repeat(40), 'issue-1-solver': 'a'.repeat(40) } },
  {
    api: async (endpoint, options) => {
      if (options.method === 'GET') return [[{ ref: 'refs/' + endpoint.split('/matching-refs/')[1], object: { sha: 'a'.repeat(40) } }]];
      if (options.method === 'PATCH') return { state: 'closed', number: Number(endpoint.split('/').at(-1)) };
      if (options.method === 'DELETE') throw new Error('gh: Repository rule violations found\nCannot delete this branch\n (HTTP 422)');
    },
    summaryFile: null,
  }
);
console.log(JSON.stringify(result));
