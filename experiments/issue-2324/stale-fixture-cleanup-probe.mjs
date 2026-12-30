// Exercise the real cleanup logic with GitHub API responses and no network.
import console from 'node:console';
import { cleanupStaleFixtures } from '../../src/lib/github/automation/fixtures/cleanup-task-fixtures.mjs';
const repository = 'fixture/task';
const base = 'e2e/hello-world/1/agent-formal-ai';
const head = 'issue-1-fixture';
const mutations = [];
await cleanupStaleFixtures({
  repository,
  log() {},
  warn() {},
  list: async endpoint => {
    if (endpoint.includes('/branches?'))
      return [
        { name: base, commit: { sha: 'a'.repeat(40) } },
        { name: head, commit: { sha: 'b'.repeat(40) } },
      ];
    if (endpoint.includes('/pulls?')) return endpoint.includes('state=all') ? [{ number: 1, state: 'closed', base: { ref: base }, head: { ref: head, sha: 'b'.repeat(40), repo: { full_name: repository } } }] : [];
    return [];
  },
  api: async (endpoint, options) => {
    if (endpoint.includes('/commits/')) return { commit: { committer: { date: '2000-01-01T00:00:00Z' } } };
    if (endpoint.includes('/rules/branches/')) return [];
    if (endpoint.includes('/matching-refs/')) {
      const branch = endpoint.split('/matching-refs/heads/')[1];
      return mutations.some(row => row.endpoint.endsWith('/' + branch)) ? [[]] : [[{ ref: 'refs/heads/' + branch, object: { sha: (branch === base ? 'a' : 'b').repeat(40) } }]];
    }
    mutations.push({ endpoint, ...options });
    return {};
  },
});
console.log(JSON.stringify(mutations));
