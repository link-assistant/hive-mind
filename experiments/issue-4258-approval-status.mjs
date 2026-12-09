// Quick check: checkWorkflowApprovalStatus judges the HEAD commit's runs only.
import { checkWorkflowApprovalStatus } from '../src/contributing-guidelines.lib.mjs';
const runs = [
  { name: 'CI', status: 'action_required', conclusion: null, event: 'pull_request' },
  { name: 'Lint', status: 'completed', conclusion: 'action_required', event: 'pull_request_target' },
  { name: 'Dispatch', status: 'completed', conclusion: 'action_required', event: 'workflow_dispatch' },
];
console.log(JSON.stringify(await checkWorkflowApprovalStatus('o', 'r', { prNumber: 1, resolveHeadSha: async () => 'abc', listRuns: async () => runs })));
