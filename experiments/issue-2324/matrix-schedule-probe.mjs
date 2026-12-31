// Exercise the production scheduler with complete and skipped GitHub runs.
/* global process, console, URL */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { E2E_MATRIX } from '../../src/lib/github/automation/e2e-hello-world.mjs';
import * as harness from '../../src/lib/github/automation/fixtures/e2e-matrix-harness.mjs';

const scenario = process.argv[2] || 'skipped';
// Issue #3332: the matrix tests the shipped version; the GitHub release and
// crates.io are only compared. 'error' makes a lookup fail.
const shipped = process.env.PROBE_SHIPPED || '0.352.1';
const releaseTag = process.env.PROBE_RELEASE || 'v0.352.1';
const crates = process.env.PROBE_CRATES || '0.352.1';
const currentTag = process.env.PROBE_TESTED || 'v0.352.1';
const files = new Map();
const requests = [];
let output = '';
let lastDownload;
const rows = E2E_MATRIX.map(({ tool, model }) => ({ name: `${tool} / ${model}`, status: 'completed', conclusion: 'success' }));
const candidateRows = ['complete', 'stale'].includes(scenario) ? rows : scenario === 'missing' ? rows.slice(1) : rows.map(row => ({ ...row, conclusion: scenario === 'failed' ? 'failure' : 'skipped' }));
const exportsFor = {
  'node:fs': {
    appendFileSync: (_, text) => {
      output += text;
    },
    mkdirSync() {},
    readFileSync: file => {
      if (!files.has(file)) throw new Error('Artifact missing');
      return files.get(file);
    },
    writeFileSync: (file, text) => files.set(file, text),
  },
  'node:fs/promises': { mkdtemp: async () => '/tmp/matrix-metadata-fixture', rm: async () => {} },
  'node:os': { tmpdir: () => '/tmp' },
  'node:path': { join },
  '../e2e-hello-world.mjs': { E2E_MATRIX },
  '../fixtures/e2e-matrix-harness.mjs': {
    ...harness,
    readShippedFormalAiVersion: () => shipped,
    fetchLatestCrateVersion: async () => {
      if (crates === 'error') throw new Error('crates.io unreachable');
      return crates;
    },
  },
  '../actions.mjs': {
    ghJson: async args => {
      requests.push(args);
      if (args[0] === 'release') {
        if (releaseTag === 'error') throw new Error('release lookup failed');
        return { tagName: releaseTag };
      }
      if (args[1] === 'list') return [{ databaseId: 2 }, { databaseId: 1 }];
      if (args[1] === 'view') return { jobs: args[2] === '2' ? candidateRows : rows };
      throw new Error(`Unexpected request: ${args.join(' ')}`);
    },
    gh: async args => {
      requests.push(args);
      lastDownload = args[2];
      files.set(join(args.at(-1), 'matrix.json'), JSON.stringify({ runId: scenario === 'stale' ? '77' : args[2], formalAiTag: args[2] === '2' ? currentTag : 'v0.351.0' }));
    },
  },
};
// Issue #2923: `workflow_run-<conclusion>` replays the release completion that triggers the matrix.
const logs = [];
const env = { GITHUB_REPOSITORY: 'owner/repo', GITHUB_EVENT_NAME: 'schedule', GITHUB_OUTPUT: '/tmp/output', GITHUB_STEP_SUMMARY: '/tmp/summary', E2E_METADATA_DIR: '/tmp/result' };
if (scenario.startsWith('workflow_run-')) {
  Object.assign(env, { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: '/tmp/event.json' });
  files.set('/tmp/event.json', JSON.stringify({ workflow_run: { id: 37983302098, name: 'Checks and release', conclusion: scenario.slice('workflow_run-'.length), head_branch: 'main' } }));
}
const context = vm.createContext({ process: { env }, console: { log: line => logs.push(line) } });
const script = new vm.SourceTextModule(readFileSync(new URL('../../src/lib/github/automation/commands/e2e-matrix-schedule.mjs', import.meta.url), 'utf8'), { context });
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
await script.evaluate();
console.log(JSON.stringify({ scenario, output, logs, lastDownload, requests, metadata: JSON.parse(files.get('/tmp/result/matrix.json')) }));
