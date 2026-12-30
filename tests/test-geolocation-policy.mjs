#!/usr/bin/env node
/**
 * @hive-mind-test-suite default,pr-essential
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCodexGeolocationConfigArgs, buildGeolocationEnv, isGeolocationSharingEnabled, SHARE_GEOLOCATION_OPTION, withGeolocationPolicy } from '../src/lib/prompts/geolocation-policy.mjs';
import { getWorkLocale, setWorkLocale } from '../src/lib/i18n/i18n.mjs';
import { SOLVE_OPTION_DEFINITIONS, parseArguments } from '../src/lib/cli/solve/config.mjs';
import { getSolvePassthroughOptionNames } from '../src/lib/cli/hive/config.mjs';
import { getPreservedSolveCliArgs } from '../src/lib/cli/solve/forwarded-args.mjs';
import { buildArgsFromParsedArgv } from '../src/lib/cli/option-forwarding.mjs';
import { buildAgentCommanderControllerOptions } from '../src/lib/agents/tools/agent-commander.mjs';
import { parseTaskArguments } from '../src/lib/cli/tasks/config.mjs';
import { buildStartAgentArgs } from '../src/lib/cli/tasks/agent-command.mjs';

import { withTaskMemory } from '../src/lib/prompts/task-memory.mjs';

// Each adapter reads a fresh cgroup sample. Only headroom may change between reads.
const stablePrompt = text => text.replace(/Current headroom (?:[0-9]+\.[0-9]{2} GiB|unknown)\./, 'Current headroom <sample>.');
const tools = ['claude', 'codex', 'agent', 'opencode', 'gemini', 'qwen'];
const privateArgs = ['-c', 'tools.web_search.location={country="",region="",city="",timezone=""}'];

test('location sharing requires an explicit boolean opt-in', () => {
  assert.equal(SHARE_GEOLOCATION_OPTION.default, false);
  assert.equal(SOLVE_OPTION_DEFINITIONS['share-geolocation'], SHARE_GEOLOCATION_OPTION);
  for (const argv of [undefined, {}, { shareGeolocation: false }, { shareGeolocation: 'true' }]) {
    assert.equal(isGeolocationSharingEnabled(argv), false);
    assert.deepEqual(buildGeolocationEnv(argv), { TZ: 'UTC' });
    assert.deepEqual(buildCodexGeolocationConfigArgs(argv), privateArgs);
  }
  for (const argv of [{ shareGeolocation: true }, { 'share-geolocation': true }]) {
    assert.equal(isGeolocationSharingEnabled(argv), true);
    assert.deepEqual(buildGeolocationEnv(argv), {});
    assert.deepEqual(buildCodexGeolocationConfigArgs(argv), []);
  }
});

test('all six system prompt builders apply the selected policy', async () => {
  const previous = getWorkLocale();
  setWorkLocale('en');
  try {
    for (const tool of tools) {
      const { buildSystemPrompt } = await import(`../src/lib/prompts/${tool}.mjs`);
      for (const shareGeolocation of [false, true]) {
        const params = { owner: 'example', repo: 'project', issueNumber: 1, prNumber: 2, branchName: 'test', argv: { tool, shareGeolocation } };
        const prompt = buildSystemPrompt(params);
        assert.ok(prompt.includes(withGeolocationPolicy('', params.argv)), `${tool}: policy missing`);
        assert.ok(prompt.includes(shareGeolocation ? 'minimum precision' : 'IP-geolocation'), `${tool}: wrong preference`);
        assert.equal(withGeolocationPolicy(prompt, params.argv), prompt, `${tool}: duplicated policy`);
      }
    }
  } finally {
    setWorkLocale(previous);
  }
});

test('every work locale supplies both policies', () => {
  const previous = getWorkLocale();
  try {
    for (const locale of ['en', 'ru', 'zh', 'hi']) {
      setWorkLocale(locale);
      const privatePolicy = withGeolocationPolicy('custom instructions');
      const allowedPolicy = withGeolocationPolicy('custom instructions', { shareGeolocation: true });
      assert.ok(privatePolicy.startsWith('custom instructions\n\n'));
      assert.notEqual(privatePolicy, allowedPolicy);
      assert.ok(privatePolicy.length > 100);
    }
  } finally {
    setWorkLocale(previous);
  }
});

test('hive forwarding and solve relaunches preserve both choices', async () => {
  assert.ok(getSolvePassthroughOptionNames().includes('share-geolocation'));
  for (const flag of ['--share-geolocation', '--no-share-geolocation']) {
    const preserved = getPreservedSolveCliArgs({ rawArgs: ['https://github.com/example/project/issues/1', flag] });
    assert.deepEqual(preserved, [flag]);
    const argv = await parseArguments(undefined, () => ['https://github.com/example/project/issues/1', ...preserved]);
    assert.equal(argv.shareGeolocation, flag === '--share-geolocation');
    assert.equal(parseTaskArguments(['node', 'task', 'Example task', flag]).shareGeolocation, argv.shareGeolocation);
    const forwarded = buildArgsFromParsedArgv({ argv, definitions: SOLVE_OPTION_DEFINITIONS, optionNames: ['share-geolocation'] });
    assert.equal((await parseArguments(undefined, () => ['https://github.com/example/project/issues/1', ...forwarded])).shareGeolocation, argv.shareGeolocation);
  }
});

test('agent-commander and task planning preserve privacy and opt-in', () => {
  for (const tool of tools) {
    for (const shareGeolocation of [false, true]) {
      const argv = { shareGeolocation };
      const controller = buildAgentCommanderControllerOptions({ tool, tempDir: '/tmp/test', prompt: 'task', systemPrompt: 'custom instructions', argv });
      assert.equal(stablePrompt(controller.systemPrompt), stablePrompt(withTaskMemory(withGeolocationPolicy('custom instructions', argv))));
      assert.equal(controller.toolOptions.extraEnv?.TZ, shareGeolocation ? undefined : 'UTC');
      if (tool === 'codex') assert.equal(controller.toolOptions.extraArgs.includes(privateArgs[1]), !shareGeolocation);
      const args = buildStartAgentArgs({ tool, workingDirectory: '/tmp/test', prompt: 'task', systemPrompt: 'custom instructions', model: 'default', isolation: 'none', ...argv });
      assert.equal(stablePrompt(args[args.indexOf('--system-prompt') + 1]), stablePrompt(controller.systemPrompt));
      assert.equal(args.includes('TZ=UTC'), !shareGeolocation);
      assert.equal(args.includes(privateArgs[1]), tool === 'codex' && !shareGeolocation);
    }
  }
});
