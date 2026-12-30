import process from 'node:process';
import { URL } from 'node:url';
// Finite offline collaborators for running the real hive entry point in regressions.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs';
import * as path from 'node:path';

const scenario = process.env.HIVE_FIXTURE_SCENARIO;
const parentScenario = scenario.startsWith('parent-prs');
const root = new URL('../../src/', import.meta.url);
const url = name => new URL(name, root).href;
const noop = '() => {}';
const stubs = new Map();
const stub = (name, source) => stubs.set(url(name), source);
globalThis.use = async name => {
  if (name === 'fs') return fs;
  if (name === 'path') return { ...path, default: path };
  if (name === 'command-stream') return { $: async () => ({ code: 0, stdout: '', stderr: '' }) };
  if (name.startsWith('getenv')) return (key, fallback) => process.env[key] ?? fallback;
  if (name.startsWith('links-notation')) return import('links-notation');
  throw new Error(`Unexpected dependency: ${name}`);
};
stub('instrument.mjs', '');
// Issue #3356: the real sweeper would query GitHub and write ~/.hive-mind state on start.
stub('lib/github/pulls/merged-pr-sweeper.mjs', `export const startMergedPullRequestSweeper = () => ({ stop: ${noop}, runOnce: async () => null }), sweepScope = () => null;`);
stub(
  'lib.mjs',
  `
export const log = async (message, { verbose = false } = {}) => { if (!verbose || global.verboseMode) console.log(message); };
export const cleanErrorMessage = error => error.message || String(error);
export const formatTimestamp = () => 'fixture';
export const getAbsoluteLogPath = async () => '/tmp/hive-fixture.log';
export const setLogFile = ${noop}, cleanupTempDirectories = ${noop}, setupVerboseLogInterceptor = ${noop}, setupStdioLogInterceptor = ${noop};
`
);
stub('lib/telemetry/sentry.mjs', `export const initializeSentry = ${noop}, addBreadcrumb = ${noop}, reportError = ${noop}; export const withSentry = fn => fn;`);
stub('lib/runtime/exit-handler.mjs', `export const initializeExitHandler = ${noop}, installGlobalExitHandlers = ${noop}, delegateSignalHandling = ${noop}; export const safeExit = async (code, reason) => { console.log('EXIT:', code, reason); process.exit(code); };`);
stub('lib/agents/tools/claude.mjs', 'export const validateClaudeConnection = async () => true;');
stub('memory-check.mjs', 'export const checkSystem = async () => ({ success: true });');
stub('lib/agents/tools/runtime/connection-validation.mjs', "export const validateToolConnection = async () => { console.log('FIXTURE_TOOL_CHECK'); return true; };");
stub('lib/agents/config/audit.mjs', `export const isAgentConfigAutoRepairEnabled = () => false, runAgentConfigAudit = ${noop};`);
stub('lib/resources/disk-guard.mjs', `export const EXIT_CODE_INSUFFICIENT_DISK_SPACE = 75, ensureDiskSpaceForWorker = async () => ({ ok: ${scenario !== 'disk-halt'}, freeMB: ${scenario === 'disk-halt' ? 0 : 99999} }), extractSolverWorkspacePaths = () => [];`);
stub('lib/resources/reclaimable-space.mjs', `export const logReclaimableSpace = ${noop}, formatReclaimableSpaceLines = () => [];`);
if (!parentScenario) stub('lib/github/hive/recheck.mjs', `export const recheckIssueConditions = async () => ({ shouldProcess: ${scenario !== 'recheck-skip'}, reason: 'An open pull request appeared', pullRequests: [{ state: 'OPEN', url: 'https://github.com/link-assistant/calculator/pull/228' }] });`);
if (!parentScenario)
  stub(
    'lib/github/hive/issue-relations.mjs',
    `
export * from ${JSON.stringify(url('lib/github/hive/issue-relations.mjs?production'))};
let waiting = [];
export const createGhGraphQLRunner = () => {}, createIssueRelationsFetcher = () => {};
export const createIssueRelationsGate = () => ({
filterReadyIssues: async issues => { waiting = ${scenario === 'blocked' ? 'issues' : scenario === 'partial' ? 'issues.slice(1)' : '[]'}; return issues.filter(issue => !waiting.includes(issue)); },
checkIssueReady: async () => ({ ready: true }),
shouldStartAnotherOnceRound: () => false, getWaitingCount: () => waiting.length, getWaitingIssues: () => waiting.map(issue => issue.url)
});`
  );
// Keep the real discovery and recheck parsers. Replace only the transports.
stub(
  'lib/github/issues/issue-link-verification.mjs',
  `
  export * from ${JSON.stringify(url('lib/github/issues/issue-link-verification.mjs?production'))};
  export {answerGh as runLinkGh} from ${JSON.stringify(new URL('parent-pr-fixture-data.mjs', import.meta.url).href)};
`
);
if (parentScenario) {
  stub('lib/github/rate-limit.mjs', `export { answerGh as execGhWithRetry } from ${JSON.stringify(new URL('parent-pr-fixture-data.mjs', import.meta.url).href)}; export const wrapDollarWithGhRetry = value => value, ghWithRateLimitRetry = fn => fn();`);
}
stub(
  'lib/github/index.mjs',
  `
import { readFileSync } from 'node:fs';
export { parseGitHubUrl } from ${JSON.stringify(url('lib/github/urls/url-parser.mjs'))};
export const checkGitHubPermissions = async () => true, isRateLimitError = () => false;
const issues = JSON.parse(readFileSync(${JSON.stringify(new URL('../../docs/case-studies/issue-2685/data/calculator-open-issues.json', import.meta.url).pathname)}, 'utf8')).filter(issue => !issue.pull_request).map(issue => ({ ...issue, url: issue.html_url }));
export const fetchAllIssuesWithPagination = async () => {
  ${scenario === 'discovery-error' ? "throw new Error('GitHub discovery unavailable');" : `return ${scenario === 'empty' ? '[]' : parentScenario || ['all-prs', 'blocked', 'partial'].includes(scenario) ? 'issues' : 'issues.slice(0, 1)'};`}
};
export const fetchProjectIssues = fetchAllIssuesWithPagination;
export const batchCheckArchivedRepositories = async () => (${scenario === 'archived' ? "{ 'link-assistant/calculator': true }" : '{}'});
${
  parentScenario
    ? `export { batchCheckPullRequestsForIssues } from ${JSON.stringify(url('lib/github/batch.mjs'))};`
    : `export const batchCheckPullRequestsForIssues = async (owner, repo, numbers) => Object.fromEntries(numbers.map(number => [number, {
openPRCount: ${scenario === 'all-prs' ? 1 : 0}, linkedPRs: ${scenario === 'all-prs' ? "[{ number: 228, state: 'OPEN', url: 'https://github.com/link-assistant/calculator/pull/228' }]" : '[]'}
}]));`
}`
);
stub('lib/github/pulls/list-solution-drafts.mjs', 'export const listSolutionDrafts = async () => {};');
stub('lib/github/graphql.mjs', 'export const tryFetchIssuesWithGraphQL = async () => ({ success: false });');
stub('youtrack/index.mjs', `export const validateYouTrackConfig = ${noop}, testYouTrackConnection = async () => true, createYouTrackConfigFromEnv = () => ({ projectCode: 'TEST', stage: 'Ready' });`);
stub('lib/github/issues/youtrack-sync.mjs', `export const syncYouTrackToGitHub = async () => { ${scenario === 'discovery-error' ? "throw new Error('GitHub discovery unavailable');" : 'return [];'} }, formatIssuesForHive = issues => issues;`);

registerHooks({
  load(moduleUrl, context, nextLoad) {
    if (stubs.has(moduleUrl)) return { format: 'module', source: stubs.get(moduleUrl), shortCircuit: true };
    if (moduleUrl === url('cli/hive.mjs')) {
      // Speed up polling without changing queue or outcome behavior.
      const source = readFileSync(new URL(moduleUrl), 'utf8').replaceAll('interruptibleDelay(5000)', 'interruptibleDelay(10)');
      return { format: 'module', source, shortCircuit: true };
    }
    return nextLoad(moduleUrl, context);
  },
});
