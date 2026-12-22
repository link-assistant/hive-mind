#!/usr/bin/env node
/**
 * Version Info Unit Tests
 *
 * Tests for the lib/version/info.mjs functionality:
 * - Parallel execution performance (issue #1320)
 * - Version message formatting by language groups
 * - Restart warning for version mismatch
 * - AI agent version checks (--tool options)
 *
 * Run with: node tests/test-version-info.mjs
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1320
 */

import assert from 'node:assert/strict';
import { getVersionInfo as gatherVersionInfo, formatVersionMessage } from '../src/lib/version/info.mjs';
import { preloadAllLocales } from '../src/lib/i18n/i18n.mjs';
import { test, asyncTest, printSummary, getFailCount } from './test-helpers.mjs';

// Unit tests must not launch all installed AI agents and language runtimes on
// every assertion. Real process cleanup is covered by issue-2613-regressions.
const runCommand = async command => {
  if (command.startsWith('uname')) return '6.8.0-test';
  if (command.includes('/etc/os-release')) return 'PRETTY_NAME="Test Linux"';
  if (command.includes('/proc/1/cgroup')) return 'docker';
  if (command.startsWith('git ')) return 'git version 2.43.0';
  return null;
};
const getVersionInfo = (verbose, processVersion) => gatherVersionInfo(verbose, processVersion, { runCommand });

await preloadAllLocales();

// ============================================================================
// getVersionInfo Tests
// ============================================================================

console.log('\n📋 getVersionInfo Tests\n');

await asyncTest('getVersionInfo returns success object', async () => {
  const result = await getVersionInfo(false);
  assert.ok(result.success === true, 'Result should have success: true');
  assert.ok(result.versions, 'Result should have versions object');
});

await asyncTest('getVersionInfo includes gatherTimeMs metric', async () => {
  const result = await getVersionInfo(false);
  assert.ok(typeof result.gatherTimeMs === 'number', 'gatherTimeMs should be a number');
  assert.ok(result.gatherTimeMs >= 0, 'gatherTimeMs should be non-negative');
});

const REASONABLE_VERSION_INFO_TIME_MS = 30000;

await asyncTest('getVersionInfo completes within the reasonable CI bound', async () => {
  const startTime = Date.now();
  await getVersionInfo(false);
  const duration = Date.now() - startTime;
  // Some commands have 5s timeouts plus fallbacks, so the CI guard should catch
  // sequential regressions without failing on normal runner jitter.
  assert.ok(duration < REASONABLE_VERSION_INFO_TIME_MS, `Version gathering took ${duration}ms, expected < ${REASONABLE_VERSION_INFO_TIME_MS}ms`);
  console.log(`   (actual time: ${duration}ms)`);
});

await asyncTest('getVersionInfo includes hiveMind version', async () => {
  const result = await getVersionInfo(false);
  assert.ok(result.versions.hiveMind, 'Should have hiveMind version');
  // Should be a version string like "1.23.12"
  assert.ok(/^\d+\.\d+\.\d+/.test(result.versions.hiveMind), 'hiveMind should be a semver version');
});

await asyncTest('getVersionInfo includes Node.js version from process', async () => {
  const result = await getVersionInfo(false);
  assert.ok(result.versions.node, 'Should have node version');
  assert.equal(result.versions.node, process.version, 'Node version should match process.version');
});

await asyncTest('getVersionInfo includes platform info', async () => {
  const result = await getVersionInfo(false);
  assert.ok(result.versions.platformOs, 'Should have platform OS info');
  assert.ok(result.versions.platformArch, 'Should have platform architecture info');
  assert.ok(result.versions.platformEnvironment, 'Should have platform environment info');
  assert.ok(result.versions.platformKernel, 'Should have platform kernel info');
});

await asyncTest('getVersionInfo includes AI agent version fields', async () => {
  const result = await getVersionInfo(false);
  // These fields should exist (may be null if tools not installed)
  assert.ok('claudeCode' in result.versions, 'Should have claudeCode field');
  assert.ok('agent' in result.versions, 'Should have agent field');
  assert.ok('codex' in result.versions, 'Should have codex field');
  assert.ok('opencode' in result.versions, 'Should have opencode field');
  assert.ok('qwenCode' in result.versions, 'Should have qwenCode field');
  assert.ok('gemini' in result.versions, 'Should have gemini field');
  assert.ok('copilot' in result.versions, 'Should have copilot field');
});

await asyncTest('getVersionInfo with processVersion tracks restart warning', async () => {
  // Test with matching versions
  const resultMatch = await getVersionInfo(false, '1.23.12');
  // needsRestart depends on actual package version, so just check the field exists
  assert.ok('needsRestart' in resultMatch.versions, 'Should have needsRestart field');

  // Test with different process version
  const resultDiff = await getVersionInfo(false, '0.0.1');
  assert.ok(resultDiff.versions.needsRestart === true, 'needsRestart should be true when versions differ');
  assert.equal(resultDiff.versions.processVersion, '0.0.1', 'processVersion should be passed value');
});

// ============================================================================
// formatVersionMessage Tests
// ============================================================================

console.log('\n📋 formatVersionMessage Tests\n');

test('formatVersionMessage returns string', () => {
  const versions = {
    hiveMind: '1.23.12',
    node: 'v20.20.0',
    platform: 'linux (x64)',
  };
  const message = formatVersionMessage(versions);
  assert.ok(typeof message === 'string', 'Should return a string');
});

test('formatVersionMessage includes Hive-Mind header', () => {
  const versions = {
    hiveMind: '1.23.12',
    node: 'v20.20.0',
  };
  const message = formatVersionMessage(versions);
  assert.ok(message.includes('*🤖 Hive-Mind*'), 'Should include Hive-Mind header');
  assert.ok(message.includes('1.23.12'), 'Should include version number');
});

test('formatVersionMessage shows restart warning when needsRestart is true', () => {
  const versions = {
    hiveMind: '1.23.12',
    processVersion: '1.22.0',
    needsRestart: true,
    node: 'v20.20.0',
  };
  const message = formatVersionMessage(versions);
  assert.ok(message.includes('restart needed'), 'Should show restart warning');
  assert.ok(message.includes('1.22.0'), 'Should show process version');
});

test('formatVersionMessage does not show restart warning when needsRestart is false', () => {
  const versions = {
    hiveMind: '1.23.12',
    processVersion: '1.23.12',
    needsRestart: false,
    node: 'v20.20.0',
  };
  const message = formatVersionMessage(versions);
  assert.ok(!message.includes('restart needed'), 'Should not show restart warning');
});

test('formatVersionMessage groups JavaScript tools under JavaScript/Node.js section', () => {
  const versions = {
    hiveMind: '1.23.12',
    node: 'v20.20.0',
    bun: '1.3.9',
    deno: 'deno 2.6.9',
    npm: '11.10.0',
  };
  const message = formatVersionMessage(versions);
  assert.ok(message.includes('*📦 JavaScript/Node.js*'), 'Should have JavaScript/Node.js section');
  assert.ok(message.includes('Node.js'), 'Should include Node.js');
  assert.ok(message.includes('Bun'), 'Should include Bun');
  assert.ok(message.includes('Deno'), 'Should include Deno');
});

test('formatVersionMessage groups Python tools under Python section', () => {
  const versions = {
    hiveMind: '1.23.12',
    python: 'Python 3.14.3',
    pyenv: 'pyenv 2.6.22',
  };
  const message = formatVersionMessage(versions);
  assert.ok(message.includes('*🐍 Python*'), 'Should have Python section');
  assert.ok(message.includes('Python'), 'Should include Python');
  assert.ok(message.includes('Pyenv'), 'Should include Pyenv');
});

test('formatVersionMessage groups Rust tools under Rust section', () => {
  const versions = {
    hiveMind: '1.23.12',
    rust: 'rustc 1.93.1',
    cargo: 'cargo 1.93.1',
  };
  const message = formatVersionMessage(versions);
  assert.ok(message.includes('*🦀 Rust*'), 'Should have Rust section');
  assert.ok(message.includes('Rustc'), 'Should include Rustc');
  assert.ok(message.includes('Cargo'), 'Should include Cargo');
});

test('formatVersionMessage groups AI agents under AI Agents section', () => {
  const versions = {
    hiveMind: '1.23.12',
    claudeCode: 'Claude Code 2.1.41',
    agent: 'agent 1.0.0',
    codex: 'codex 1.0.0',
  };
  const message = formatVersionMessage(versions);
  assert.ok(message.includes('*🎭 AI Agents*'), 'Should have AI Agents section');
  assert.ok(message.includes('Claude Code'), 'Should include Claude Code');
  assert.ok(message.includes('Agent CLI'), 'Should include Agent CLI');
  assert.ok(message.includes('Codex'), 'Should include Codex');
});

test('formatVersionMessage shows mixed Playwright MCP connection state for Claude and Codex', () => {
  const versions = {
    hiveMind: '1.23.12',
    playwrightMcp: '@playwright/mcp@0.0.69',
    playwrightMcpClaudeStatus: 'playwright: connected',
    playwrightMcpCodexStatus: null,
  };
  const message = formatVersionMessage(versions);
  assert.ok(message.includes('Playwright MCP: `0.0.69 | Claude Code: connected | Codex: not connected`'), `Expected mixed MCP status format but got: ${message}`);
});

test('formatVersionMessage groups C/C++ tools under C/C++ section', () => {
  const versions = {
    hiveMind: '1.23.12',
    gcc: 'gcc 13.3.0',
    gpp: 'g++ 13.3.0',
    clang: 'clang 18.1.3',
    cmake: 'cmake 3.28.3',
  };
  const message = formatVersionMessage(versions);
  assert.ok(message.includes('*🔨 C, C++, Assembly*'), 'Should have C, C++, Assembly section');
  assert.ok(message.includes('GCC'), 'Should include GCC');
  assert.ok(message.includes('Clang'), 'Should include Clang');
  assert.ok(message.includes('CMake'), 'Should include CMake');
});

test('formatVersionMessage does not include empty sections', () => {
  const versions = {
    hiveMind: '1.23.12',
    node: 'v20.20.0',
    // No Rust tools
    // No Java tools
  };
  const message = formatVersionMessage(versions);
  assert.ok(!message.includes('*🦀 Rust*'), 'Should not have Rust section when no Rust tools');
  assert.ok(!message.includes('*☕ Java*'), 'Should not have Java section when no Java tools');
});

test('formatVersionMessage includes platform at the end', () => {
  const versions = {
    hiveMind: '1.23.12',
    node: 'v20.20.0',
    platform: 'linux (x64)',
  };
  const message = formatVersionMessage(versions);
  assert.ok(message.includes('*💻 Platform*'), 'Should have Platform section');
  assert.ok(message.includes('linux (x64)'), 'Should include platform info');
  // Platform should be at the end
  const platformIndex = message.indexOf('*💻 Platform*');
  const lastSectionIndex = Math.max(message.indexOf('*🛠 Development Tools*'), message.indexOf('*🔨 C/C++*'), message.indexOf('*🐍 Python*'));
  assert.ok(platformIndex > lastSectionIndex, 'Platform section should be at the end');
});

test('formatVersionMessage localizes Russian UI labels', () => {
  const versions = {
    hiveMind: '1.69.10',
    processVersion: '1.69.9',
    needsRestart: true,
    claudeCode: 'Claude Code 2.1.138',
    node: 'v24.11.1',
    playwrightMcp: '@playwright/mcp@0.0.75',
    playwrightMcpClaudeStatus: 'playwright: connected',
    playwrightMcpCodexStatus: null,
    git: 'git version 2.43.0',
    chrome: 'Google Chrome 147.0.7491.0',
    platformEnvironment: 'docker container',
    platformArch: 'AMD64',
    platformOs: 'Ubuntu 24.04.4 LTS',
    platformKernel: 'Linux 6.8.0-55-generic',
  };

  const message = formatVersionMessage(versions, { locale: 'ru' });

  assert.ok(message.includes('• Версия: `1.69.10`'), 'Should translate Hive-Mind version label');
  assert.ok(message.includes('требуется перезапуск'), 'Should translate restart warning');
  assert.ok(message.includes('*🎭 AI-агенты*'), 'Should translate AI Agents section');
  assert.ok(message.includes('*🌐 Браузеры*'), 'Should translate Browsers section');
  assert.ok(message.includes('*🎭 Автоматизация браузера*'), 'Should translate Browser Automation section');
  assert.ok(message.includes('*🛠 Инструменты разработки*'), 'Should translate Development Tools section');
  assert.ok(message.includes('*💻 Платформа*'), 'Should translate Platform section');
  assert.ok(message.includes('• Среда: `docker container`'), 'Should translate platform environment label');
  assert.ok(message.includes('Claude Code: подключено'), 'Should translate MCP connected status');
  assert.ok(message.includes('Codex: не подключено'), 'Should translate MCP disconnected status');
  assert.ok(!message.includes('Version:'), 'Should not leak English Version label');
  assert.ok(!message.includes('*💻 Platform*'), 'Should not leak English Platform section');
  assert.ok(!message.includes('connected | Codex: not connected'), 'Should not leak English MCP statuses');
});

// ============================================================================
// Summary
// ============================================================================

printSummary();

if (getFailCount() > 0) {
  process.exit(1);
}
