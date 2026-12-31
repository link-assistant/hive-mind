#!/usr/bin/env node
/** Issue #2406: every tool is given the same complete-delivery goal, and Codex keeps its native goals. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ISSUE_COMPLETION_GOAL, getRequirementsReportSubPrompt } from '../src/lib/prompts/issue-completion.mjs';
import { buildDeepAnalysisPrompt } from '../src/lib/prompts/deep-analysis.mjs';
import { getUpdateAllDependenciesSubPrompt } from '../src/lib/prompts/update-dependencies.mjs';
import { getExperimentsExamplesSubPrompt } from '../src/lib/prompts/experiments-examples.mjs';
import { getArchitectureCareSubPrompt } from '../src/lib/prompts/architecture-care.mjs';
import { buildRequestedBaseBranchDirective } from '../src/lib/prompts/solve-option-contract.mjs';
import { buildWorkLanguageDirective } from '../src/lib/prompts/work-language.mjs';
import { buildCodexAuxiliaryDisableConfigArgs, buildCodexEssentialFeatureConfigArgs, describeAuxiliaryModelCallsPolicy } from '../src/lib/agents/auxiliary-model-calls-policy.mjs';
import { buildAgentCommanderToolOptions } from '../src/lib/agents/tools/agent-commander.mjs';
import { readFile } from 'node:fs/promises';

const tools = ['agent', 'claude', 'codex', 'gemini', 'opencode', 'qwen'];
const params = { issueUrl: 'https://github.com/link-assistant/hive-mind/issues/2406', issueNumber: 2406, prNumber: 2407, prUrl: 'https://github.com/link-assistant/hive-mind/pull/2407', branchName: 'issue-2406', tempDir: '/tmp/work', workspaceTmpDir: '/tmp/work-tmp', owner: 'link-assistant', repo: 'hive-mind', argv: {} };

for (const tool of tools) {
  test(`${tool}: system, initial and continuation prompts carry the complete-delivery goal`, async () => {
    const prompts = await import(`../src/lib/prompts/${tool}.mjs`);
    for (const isContinueMode of [false, true]) {
      const user = prompts.buildUserPrompt({ ...params, isContinueMode });
      assert.ok(user.includes(ISSUE_COMPLETION_GOAL), `${tool} ${isContinueMode ? 'continuation' : 'initial'} prompt`);
      assert.ok(user.endsWith(isContinueMode ? 'Continue.\n' : 'Proceed.\n'));
    }
    const system = prompts.buildSystemPrompt(params);
    assert.ok(system.includes(ISSUE_COMPLETION_GOAL), `${tool} system prompt`);
    // Issue #3469: the requirements report is experimental, so by default no prompt token is spent on it.
    assert.doesNotMatch(system, /issue-requirements-snapshot|hive-mind:requirements|requirements report|merge guard/i, `${tool} default system prompt`);
    const withReport = prompts.buildSystemPrompt({ ...params, argv: { requirementsReport: true } });
    assert.match(withReport, /issue-requirements-snapshot\.mjs' 'link-assistant\/hive-mind' 2406 2407/);
    assert.match(withReport, /hive-mind:requirements:start/);
    assert.match(withReport, /"blocked"/);
  });
}

test('claude: the short minimal-context resume prompt still states the goal', async () => {
  const { buildUserPrompt } = await import('../src/lib/prompts/claude.mjs');
  const prompt = buildUserPrompt({ ...params, isContinueMode: true, feedbackLines: ['Minimal auto-restart prompt'], argv: { minimalRestartContext: true, resume: 'session-123' } });
  assert.equal(prompt, `Minimal auto-restart prompt\n${ISSUE_COMPLETION_GOAL}\n`);
});

test('codex: native goals stay enabled whether or not auxiliary calls are disabled', () => {
  assert.deepEqual(buildCodexEssentialFeatureConfigArgs(), ['-c', 'features.goals=true']);
  assert.ok(!buildCodexAuxiliaryDisableConfigArgs(true).includes('features.goals=false'));
  assert.doesNotMatch(describeAuxiliaryModelCallsPolicy('codex'), /goals/);
  for (const auxiliaryModelCallsDisabled of [true, false]) {
    const options = buildAgentCommanderToolOptions({ auxiliaryModelCallsDisabled }, 'codex');
    const args = options.extraArgs;
    const index = args.indexOf('features.goals=true');
    assert.ok(index > 0 && args[index - 1] === '-c', `agent-commander codex, aux disabled=${auxiliaryModelCallsDisabled}`);
    assert.ok(!args.includes('features.goals=false'));
  }
});

test('codex: the direct executor appends the goals flag outside the auxiliary policy', async () => {
  const source = await readFile(new URL('../src/lib/agents/tools/codex.mjs', import.meta.url), 'utf8');
  const goals = source.indexOf('buildCodexEssentialFeatureConfigArgs()');
  assert.ok(goals > 0, 'lib/agents/tools/codex.mjs appends the essential feature flags');
  assert.ok(source.lastIndexOf('if (', goals) < source.lastIndexOf('// Issue #2406', goals), 'the flags are not behind a policy condition');
});

test('optional prompts preserve explicit selections and omit absent inputs', () => {
  assert.equal(getArchitectureCareSubPrompt(), '');
  assert.equal(getArchitectureCareSubPrompt({ promptArchitectureCare: false }), '');
  assert.match(getArchitectureCareSubPrompt({ promptArchitectureCare: true }), /ARCHITECTURE\.md/);
  assert.equal(buildRequestedBaseBranchDirective({ baseBranch: '   ' }), '');
  assert.equal(buildRequestedBaseBranchDirective({ baseBranch: '  release/v2  ' }), buildRequestedBaseBranchDirective({ baseBranch: 'release/v2' }));
  assert.match(buildRequestedBaseBranchDirective({ baseBranch: 'release/v2' }), /release\/v2/);
  assert.equal(buildWorkLanguageDirective('en'), '');
  for (const [locale, language] of [
    ['ru', 'Russian'],
    ['zh', 'Chinese'],
    ['hi', 'Hindi'],
  ])
    assert.ok(buildWorkLanguageDirective(locale).includes(language));
});

test('requirements recipe never interpolates invalid issue or PR numbers as commands', () => {
  const text = getRequirementsReportSubPrompt({ ...params, issueNumber: '1 && unexpected', prNumber: '2 >file' });
  assert.doesNotMatch(text, /unexpected|>file/);
  assert.match(text, /<issue-number> <pull-request-number>/);
});

test('independent folder choices and research flags only add requested instructions', () => {
  for (const promptExamplesFolder of ['', './examples']) {
    for (const promptExperimentsFolder of ['', './experiments']) {
      const text = getExperimentsExamplesSubPrompt({ promptExperimentsFolder, promptExamplesFolder });
      assert.equal(text.includes('./examples'), Boolean(promptExamplesFolder));
      assert.equal(text.includes('./experiments'), Boolean(promptExperimentsFolder));
      assert.equal(text === '', !promptExamplesFolder && !promptExperimentsFolder);
    }
  }
  assert.equal(buildDeepAnalysisPrompt(params), '');
  assert.equal(getUpdateAllDependenciesSubPrompt({}), '');
  assert.ok(getUpdateAllDependenciesSubPrompt({ updateAllDependencies: true }).length > 0);
  for (const developmentLog of [false, true]) {
    const text = buildDeepAnalysisPrompt({ ...params, issueType: 'Bug', argv: { deepAnalysis: true, developmentLog } });
    assert.equal(text.includes('dev/log/issues/2406/pulls/2407'), developmentLog);
  }
});
