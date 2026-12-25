#!/usr/bin/env node

/**
 * @hive-mind-test-suite default
 * Unit Tests: Issue #1561 - Broken screenshot attached to pull request in fork mode
 *
 * Tests verify that:
 * 1. Fork mode → screenshot URL uses forked repo path instead of original repo
 * 2. Non-fork mode → screenshot URL uses original owner/repo (unchanged behavior)
 * 3. Each prompt contains one case-specific screenshot-link example
 * 4. Same behavior in all prompt modules
 * 5. PR head metadata wins over CLI flags, including on resumed runs
 *
 * Run with: node tests/test-fork-screenshot-url-1561.mjs
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1561
 */

import assert from 'node:assert/strict';
import { getSupportedLocales, setWorkLocale } from '../src/lib/i18n/i18n.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';
import { branchPushRepository, remoteRepositoryPath } from '../src/lib/git-hosting/push-repository.mjs';
import { test, printSummary, getFailCount } from './test-helpers.mjs';

// Import all prompt builder functions
let modules;

try {
  modules = {
    claude: await import('../src/lib/prompts/claude.mjs'),
    agent: await import('../src/lib/prompts/agent.mjs'),
    codex: await import('../src/lib/prompts/codex.mjs'),
    gemini: await import('../src/lib/prompts/gemini.mjs'),
    opencode: await import('../src/lib/prompts/opencode.mjs'),
    qwen: await import('../src/lib/prompts/qwen.mjs'),
  };
} catch (e) {
  console.error(`Failed to import prompt modules: ${e.message}`);
  process.exit(1);
}

// Common base params for tests
const baseParams = {
  owner: 'original-owner',
  repo: 'original-repo',
  issueNumber: '1790',
  prNumber: '1796',
  branchName: 'issue-1790-abc123',
  workspaceTmpDir: null,
  modelSupportsVision: true,
};

const forkUrl = 'github.com/fork-user/original-repo/blob/issue-1790-abc123';
const originalUrl = 'github.com/original-owner/original-repo/blob/issue-1790-abc123';
const forkExample = `https://${forkUrl}/docs/screenshots/result.png?raw=true`;
const originalExample = `https://${originalUrl}/docs/screenshots/result.png?raw=true`;
const occurrences = (text, value) => text.split(value).length - 1;
const screenshotLinkExamples = text => text.match(/(?:https:\/\/github\.com\/|gh api repos\/)[^\s)]*docs\/screenshots\/[^\s)]*/gu) || [];

// ===== Fork mode tests for all prompt modules =====
for (const [name, mod] of Object.entries(modules)) {
  const buildSystemPrompt = mod.buildSystemPrompt;

  console.log(`\n📋 ${name} prompts: Fork mode screenshot URLs\n`);

  test(`[${name}] Fork mode → screenshot URL uses forked repo path`, () => {
    const prompt = buildSystemPrompt({ ...baseParams, argv: { fork: true }, forkedRepo: 'fork-user/original-repo' });
    assert.ok(prompt.includes(forkUrl), 'Should use forked repo in screenshot URL');
    assert.ok(!prompt.includes(originalUrl), 'Should NOT use original repo in screenshot URL when in fork mode');
  });

  test(`[${name}] Fork mode → exposes one fork-specific screenshot-link example`, () => {
    const prompt = buildSystemPrompt({ ...baseParams, argv: { fork: true }, forkedRepo: 'fork-user/original-repo' });
    assert.equal(occurrences(prompt, forkExample), 1, 'Should include the working fork URL exactly once');
    assert.equal(screenshotLinkExamples(prompt).length, 1, 'Should not add a second screenshot-link example');
  });

  test(`[${name}] Non-fork mode → screenshot URL uses original repo`, () => {
    const prompt = buildSystemPrompt({ ...baseParams, argv: {} });
    assert.ok(prompt.includes(originalUrl), 'Should use original owner/repo in screenshot URL');
    assert.equal(occurrences(prompt, originalExample), 1, 'Should include the working same-repository URL exactly once');
    assert.equal(screenshotLinkExamples(prompt).length, 1, 'Should not add a second screenshot-link example');
  });

  test(`[${name}] Fork mode without forkedRepo → falls back to original repo`, () => {
    const prompt = buildSystemPrompt({ ...baseParams, argv: { fork: true } });
    assert.ok(prompt.includes(originalUrl), 'Should fall back to original repo when forkedRepo is not available');
  });
}

for (const [name, mod] of Object.entries(modules)) {
  test(`[${name}] the PR head overrides flags and clone repository in every locale`, () => {
    try {
      for (const locale of getSupportedLocales()) {
        setWorkLocale(locale);
        const generate = argv => mod.buildSystemPrompt({ ...baseParams, argv, forkedRepo: 'other/clone' });
        const fork = generate({ pullRequestHeadRepository: 'fork-user/original-repo' });
        const regular = generate({ fork: true, pullRequestHeadRepository: 'original-owner/original-repo' });
        assert.equal(occurrences(fork, forkExample), 1, locale);
        assert.equal(occurrences(regular, originalExample), 1, locale);
        assert.ok(!fork.includes(originalExample) && !regular.includes(forkExample));
        assert.ok(!fork.includes('{{screenshot'));
        if (locale === 'en') {
          assert.match(fork, /upstream path is wrong/);
          assert.match(regular, /same-repository PR/);
        }
      }
    } finally {
      setWorkLocale('en');
    }
  });
  test(`[${name}] resolved work repositories apply without --fork`, () => {
    assert.ok(mod.buildSystemPrompt({ ...baseParams, argv: {}, forkedRepo: 'fork-user/original-repo' }).includes(forkExample));
    assert.ok(mod.buildSystemPrompt({ ...baseParams, argv: { workRepository: 'team/renamed' } }).includes('github.com/team/renamed/blob/'));
  });
}

test('remote paths omit credentials, respect the host, and adapt GitLab examples', () => {
  const remote = new URL('https://github.com/team/repo.git');
  remote.username = 'user';
  remote.password = 'example';
  assert.equal(remoteRepositoryPath(remote.href), 'team/repo');
  assert.equal(remoteRepositoryPath('git@github.com:team/repo.git'), 'team/repo');
  assert.equal(remoteRepositoryPath('git@other.example:team/repo.git'), null);
  withTarget({ provider: 'gitlab' }, () => {
    const prompt = modules.codex.buildSystemPrompt({ ...baseParams, argv: { workRepository: 'team/group/work' } });
    assert.ok(prompt.includes('https://gitlab.com/team/group/work/-/raw/issue-1790-abc123/docs/screenshots/result.png?raw=true'));
  });
});

const shell =
  () =>
  async (strings, ...values) => {
    if (strings[0].includes('for-each-ref')) return { code: 0, stdout: 'workspace' };
    assert.equal(values[0], 'workspace');
    return { code: 0, stdout: 'git@github.com:team/renamed.git' };
  };
assert.equal(await branchPushRepository({ $: shell, branchName: baseParams.branchName }), 'team/renamed');

// ===== Regression: Vision disabled =====
console.log('\n📋 Regression: Issue #1349 compatibility\n');

for (const [name, mod] of Object.entries(modules)) {
  test(`[${name}] Vision disabled → no screenshot section`, () => {
    const prompt = mod.buildSystemPrompt({ ...baseParams, modelSupportsVision: false, argv: { fork: true }, forkedRepo: 'fork-user/original-repo' });
    assert.ok(!prompt.includes('Visual UI work and screenshots'), 'Should not include screenshot section without vision');
  });
}

// ===== Summary =====
printSummary(80);

if (getFailCount() > 0) {
  process.exit(1);
}
