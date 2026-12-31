// @hive-mind-test-skip
/**
 * Fake `gh` for tests/issue-4258-merge-blockers.test.mjs.
 *
 * Replays G-Ivan-A/mango_ba_prompts PR #520 from the case-study data in
 * dev/log/issues/4258/pulls/4259/github/mango_ba_prompts. The scenario is
 * chosen by FAKE_GH_SCENARIO:
 *   - `disabled` (default): the 3 queued `workflow_dispatch` runs, no checks,
 *     403 on actions/permissions (non-admin token).
 *   - `approval`: one `pull_request` run with status `action_required`.
 * Every call is appended to FAKE_GH_LOG; an unknown command fails like gh does.
 */
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const line = args.join(' ');
const dataDir = process.env.FAKE_GH_DATA;
const scenario = process.env.FAKE_GH_SCENARIO || 'disabled';
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${line}\n`);

const runsFixture = JSON.parse(readFileSync(join(dataDir, 'actions-runs-pr-520-head.json'), 'utf8'));
const SHA = runsFixture.workflow_runs[0].head_sha;
const repo = 'G-Ivan-A/mango_ba_prompts';
const workflowsDir = join(dataDir, 'workflows');
const workflowFiles = readdirSync(workflowsDir).sort();

const reply = value => {
  process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
  process.exit(0);
};
const fail = (message, code = 1) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

const runs = scenario === 'approval' ? [{ ...runsFixture.workflow_runs[0], id: 1, name: 'validate', event: 'pull_request', status: 'action_required', conclusion: null, path: '.github/workflows/validate.yml' }] : runsFixture.workflow_runs;

if (scenario.startsWith('workflow-result-')) runs.push({ ...runs[0], id: 17, event: 'pull_request', name: 'validate', status: 'completed', conclusion: scenario.slice('workflow-result-'.length) || null });

const codacy = JSON.parse(readFileSync(new URL('../../dev/log/issues/4452/pulls/4453/memory-check.json', import.meta.url), 'utf8'));
const checks = scenario.startsWith('codacy') ? [{ id: 1, name: 'Codacy', app: { slug: codacy.provider }, head_sha: scenario === 'codacy-stale' ? codacy.sha : SHA, status: codacy.status, conclusion: codacy.conclusion, output: { title: codacy.title }, html_url: codacy.url }] : [];
if (scenario === 'missing-workflow-success' || scenario.startsWith('workflow-result-')) checks.push({ id: 18, name: 'external', app: { slug: 'service' }, head_sha: SHA, status: 'completed', conclusion: 'success' });
if (scenario === 'runner') checks.push({ id: 17, name: 'test', app: { slug: 'github-actions' }, head_sha: SHA, status: 'completed', conclusion: 'failure', output: { title: 'Unable to start', summary: 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.' } });

const routes = [
  [/^pr view 520 --repo \S+ --json headRefOid$/, () => reply({ headRefOid: SHA })],
  [/^pr view 520 --repo \S+ --json isDraft,mergeable,mergeStateStatus,headRefOid$/, () => reply({ isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: SHA })],
  [/^api repos\/\S+\/commits\/\w+\/check-runs --paginate --slurp$/, () => reply([{ total_count: scenario === 'codacy-partial' ? 2 : checks.length, check_runs: checks }])],
  [/^api repos\/\S+\/commits\/\w+\/status --paginate --slurp$/, () => reply([{ sha: SHA, total_count: 0, statuses: [] }])],
  [/^api repos\/\S+\/actions\/runs\?head_sha=\w+&per_page=100 --paginate --slurp$/, () => reply([{ total_count: runs.length, workflow_runs: runs }])],
  [/^api repos\/\S+\/actions\/workflows --paginate --slurp$/, () => reply(`[${readFileSync(join(dataDir, 'actions-workflows.json'), 'utf8')}]`)],
  [/^api repos\/\S+\/actions\/permissions$/, () => fail('gh: You must have repository read permissions or have the repository Actions policies fine-grained permission. (HTTP 403)')],
  [new RegExp(`^api repos/${repo}$`), () => reply(readFileSync(join(dataDir, 'repository.json'), 'utf8'))],
  [/^api repos\/\S+\/pulls\/520 --jq /, () => reply({ baseRef: 'main', headRef: runsFixture.workflow_runs[0].head_branch, headRepo: repo, baseRepo: repo, changedFiles: 2, headSha: SHA })],
  [
    /^api repos\/\S+\/pulls\/520\/files\?per_page=100 --paginate --jq /,
    () =>
      reply(
        readFileSync(join(dataDir, 'pr-520-files.txt'), 'utf8')
          .trim()
          .split('\n')
          .map(name => JSON.stringify(name))
          .join('\n')
      ),
  ],
  [/^api repos\/\S+\/contents\/\.github\/workflows(\?ref=\S+)? --paginate --jq /, () => reply(workflowFiles.map(name => ({ name, download_url: null, path: `.github/workflows/${name}` })))],
  [/^api repos\/\S+\/contents\/\.github\/workflows\/([^?\s]+)(\?ref=\S+)? --jq \.content$/, match => (scenario.startsWith('missing-workflow') ? fail('gh: Workflow not available (HTTP 403)') : reply(readFileSync(join(workflowsDir, match[1])).toString('base64')))],
];

for (const [pattern, handler] of routes) {
  const match = line.match(pattern);
  if (match) handler(match);
}
fail(`fake gh: unexpected command: ${line}`);
