// Drive the real integration test without GitHub or a preconfigured global identity.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import process from 'node:process';
import console from 'node:console';
import { URL } from 'node:url';
import { disposableTarget, cleanupBranchFixture } from '../../src/lib/github/automation/fixtures/task-fixture.mjs';

const operations = [];
const identity = {};
const scenario = process.argv[2];
const warnings = [];
let cleanupReport;
let feedbackReport;
const context = vm.createContext({ AbortController: globalThis.AbortController, process: { on() {}, off() {}, env: { ENABLE_REAL_GITHUB_E2E: 'true', HIVE_MIND_FIXTURE_REPOSITORY: 'o/hive-mind-e2e' }, execPath: process.execPath }, console: { log() {}, error() {} }, URL });
const exportsFor = {
  'node:fs': { writeFileSync() {} },
  'node:assert/strict': {
    default: {
      ...assert,
      // Normalize VM arrays before comparing them with the host cleanup result.
      deepEqual: (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)), message),
    },
  },
  'node:child_process': {
    execFile: (command, args, options, callback) => {
      if (typeof options === 'function') callback = options;
      operations.push({ command, args });
      if (command === 'git') identity[args.at(-2)] = args.at(-1);
      const error = command !== 'git' && (!identity['user.name'] || !identity['user.email']) ? new Error('Git identity not configured') : null;
      callback(error, { stdout: `Issue to solve:\nNew comments on the pull request: ${scenario === 'prompt-failure' ? 1 : 2}\n`, stderr: '' });
    },
  },
  'node:util': { promisify },
  'node:fs/promises': {
    mkdtemp: async () => '/tmp/fixture',
    writeFile: async (file, content) => {
      if (file.endsWith('feedback-lines-integration.log')) feedbackReport = JSON.parse(content);
      if (file.endsWith('feedback-lines-cleanup.json')) cleanupReport = JSON.parse(content);
    },
    rm: async () => {},
  },
  'node:os': { tmpdir },
  'node:path': { join },
  'node:crypto': { randomUUID: () => 'fixture' },
  'node:timers/promises': { setTimeout: async () => {} },
  '../src/lib/github/automation/actions.mjs': {
    gh: async () => {},
    ghApi: async endpoint => (endpoint.endsWith('/pulls') ? { number: 2, html_url: 'https://github.com/fixture/task/pull/2' } : { sha: 'a'.repeat(40), object: { sha: 'a'.repeat(40) } }),
  },
  '../src/lib/github/automation/fixtures/task-fixture.mjs': {
    disposableTarget,
    fixtureBranch: () => 'e2e/integration/fixture',
    createBranchFixture: async ({ repository, baseBranch }) => ({ repository, baseBranch, issueNumber: 1, branches: [baseBranch], tips: { [baseBranch]: 'a'.repeat(40) } }),
    cleanupBranchFixture: resource =>
      cleanupBranchFixture(resource, {
        api: async (endpoint, options) => {
          if (options.method === 'GET') return !scenario ? [[]] : [[{ ref: 'refs/' + endpoint.split('/matching-refs/')[1], object: { sha: 'a'.repeat(40) } }]];
          if (options.method === 'PATCH') return { state: 'closed', number: Number(endpoint.split('/').at(-1)) };
          if (!scenario || options.method !== 'DELETE') return;
          throw new Error(scenario === 'cleanup-failure' ? 'HTTP 403: Resource not accessible' : 'HTTP 422: Repository rule violations found: Cannot delete this branch');
        },
        log: message => warnings.push(message),
        summaryFile: null,
      }),
  },
};
const script = new vm.SourceTextModule(readFileSync(new URL('../../tests/test-feedback-lines-integration.mjs', import.meta.url), 'utf8'), {
  context,
  initializeImportMeta: meta => {
    meta.main = true;
    meta.url = new URL('../../tests/test-feedback-lines-integration.mjs', import.meta.url).href;
  },
});
await script.link(
  specifier =>
    new vm.SyntheticModule(
      Object.keys(exportsFor[specifier]),
      function () {
        for (const [name, value] of Object.entries(exportsFor[specifier])) this.setExport(name, value);
      },
      { context }
    )
);
let error;
try {
  await script.evaluate();
} catch (failure) {
  if (!scenario) throw failure;
  error = failure;
}
console.log(JSON.stringify(scenario ? { error: error?.message, cause: error?.cause?.message, feedbackReport, cleanupReport, warnings, operations } : operations));
