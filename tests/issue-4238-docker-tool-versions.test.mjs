#!/usr/bin/env node
/** @hive-mind-test-suite default */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const verifier = readFileSync(new URL('../scripts/verify-docker-image.sh', import.meta.url), 'utf8');
const checkTool = verifier.match(/^check_tool\(\) \{\n[\s\S]*?^\}/m)?.[0];
const sdkmanCheck = verifier.match(/^check_tool "Rust"[^\n]*\n([\s\S]*?)^echo ""/m)?.[1];
const linkerCheck = verifier.match(/^check_tool "LLD Linker"[^\n]*$/m)?.[0];
const chromeCheck = verifier.match(/^ARCH=\$\(uname -m\)\n[\s\S]*?^fi$/m)?.[0];
const edgeCheck = verifier.match(/^MSEDGE_DIR=[\s\S]*?^fi$/m)?.[0];
const phpCheck = verifier.match(/^if command -v php[^\n]*\n[\s\S]*?^fi$/m)?.[0];
const rocqCheck = verifier.match(/^ROCQ_VERIFIED=false\n[\s\S]*?^fi$/m)?.[0];
const mcpHelpers = verifier.match(/^PLAYWRIGHT_MCP_UNAVAILABLE_RE=[\s\S]*?^echo ""$/m)?.[0];
const mcpChecks = verifier.match(/^rm -f \/tmp\/playwright-mcp-help\.txt\n([\s\S]*?)^echo ""$/m)?.[1];
assert.ok(checkTool, 'the image verifier defines a shared tool check');
assert.ok(sdkmanCheck, 'the image verifier checks SDKMAN after Rust');
assert.ok(linkerCheck, 'the image verifier checks LLD');
assert.ok(chromeCheck && edgeCheck, 'the image verifier checks system browser fallbacks');
assert.ok(phpCheck && rocqCheck, 'the image verifier checks PHP and Rocq');
assert.ok(mcpHelpers && mcpChecks, 'the image verifier checks Playwright MCP registration');

const runCheck = command => spawnSync('bash', ['-euo', 'pipefail', '-c', `${checkTool}\n${command}`], { encoding: 'utf8', timeout: 5000 });

test('an installed tool with a failing version command fails image verification', () => {
  const result = runCheck(`
    broken_tool() {
      echo 'could not initialize tool' >&2
      return 7
    }
    check_tool 'Broken tool' broken_tool --version
  `);

  assert.ifError(result.error);
  assert.notEqual(result.status, 0, 'merely being on PATH does not pass the runtime check');
  assert.match(result.stderr, /could not initialize tool/);
  assert.doesNotMatch(result.stdout, /Broken tool is accessible/);
});

test('SDKMAN checks its version with nounset scoped to its own subshell', () => {
  const result = runCheck(`
    sdkman_healthcheck_enable=true
    sdk() {
      local qualifier="$2"
      [[ "$1" == version && -z "$qualifier" && "$sdkman_healthcheck_enable" == false ]] || return 7
      printf '\\nSDKMAN! version 5.test\\nadditional details\\n'
    }
    ${sdkmanCheck}
    [[ $- == *u* && "$sdkman_healthcheck_enable" == true ]]
  `);

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /SDKMAN! version 5\.test\nadditional details\nSDKMAN is accessible/);
});

test('LLD exercises the Linux linker frontend', () => {
  const result = runCheck(`
    lld() { echo 'lld is a generic driver.' >&2; return 1; }
    ld.lld() { [[ "$1" == --version ]] && echo 'LLD 21.0.0'; }
    ${linkerCheck}
  `);

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /LLD 21\.0\.0\nLLD Linker is accessible/);
});

for (const [command, check] of [
  ['google-chrome', chromeCheck],
  ['microsoft-edge', edgeCheck],
]) {
  test(`a broken ${command} fallback fails when the cached browser is missing`, () => {
    const result = runCheck(`
      PLAYWRIGHT_CACHE=/dev/null/no-browser-cache
      uname() { echo x86_64; }
      ${command}() { echo '${command} cannot start' >&2; return 7; }
      ${check}
    `);

    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`${command} cannot start`));
    assert.doesNotMatch(result.stdout, /chrome: OK|Google Chrome is accessible|msedge: OK|Microsoft Edge is accessible/);
  });
}

for (const [name, command, check] of [
  ['PHP', 'php', phpCheck],
  ['Rocq', 'rocq', rocqCheck],
]) {
  test(`a successful ${name} probe with verbose output is accepted`, () => {
    const result = runCheck(`
      ${command}() { printf '%01024d\\n' {1..128}; }
      ${check}
    `);

    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`${name} is accessible`));
  });
}

for (const failingTool of ['Claude', 'Codex']) {
  test(`a failed ${failingTool} MCP command cannot pass with a connected row`, () => {
    const result = runCheck(`
      ${mcpHelpers}
      claude() { echo 'playwright: Connected'; return ${failingTool === 'Claude' ? 7 : 0}; }
      codex() { echo 'playwright: enabled'; return ${failingTool === 'Codex' ? 7 : 0}; }
      ${mcpChecks}
    `);

    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`${failingTool} MCP list failed`));
    assert.doesNotMatch(result.stdout, new RegExp(`${failingTool} Playwright MCP registration: OK`));
  });
}

test('empty version reports and two failed hive version probes cannot confirm an installation', () => {
  const versions = verifier.slice(verifier.indexOf('echo "Checking Hive Mind deployment'), verifier.indexOf('hive-manager --help'));
  assert.notEqual(runCheck('silent() { :; }\ncheck_tool silent silent').status, 0);
  for (const body of ['return 7', 'return 0']) {
    assert.notEqual(runCheck(`hive() { ${body}; }\nhive-manager() { ${body}; }\n${versions}`).status, 0);
  }
});

test('failed environment producers cannot feed partial commands to eval', () => {
  const pyenv = verifier.slice(verifier.indexOf('if command -v pyenv'), verifier.indexOf('export SDKMAN_DIR'));
  const opam = verifier.slice(verifier.indexOf('set +u  # opam'), verifier.indexOf('# Verify Rocq installation'));
  for (const [name, block] of [
    ['opam', opam],
    ['pyenv', pyenv],
  ]) {
    const result = runCheck(`HOME=/dev/null\n${name}() { echo "echo partial"; return 6; }\n${block}`);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /partial/);
  }
});

test('the native auth workflow requires exact assertion failures in both negative controls', () => {
  const workflow = readFileSync('.github/workflows/native-claude-auth-experiment.yml', 'utf8');
  const checks = workflow.split('\n').filter(line => line.includes('grep') && line.includes('-strict.log'));
  assert.equal(checks.length, 2);
  for (const line of checks) {
    const message = line.match(/'(?:AssertionError: )?([^']+)'/u)[1];
    const check = line.replace(/"\$RUNNER_TEMP[^"]+"/u, '-');
    for (const [output, success] of [
      [`AssertionError: ${message}`, true],
      [`assert test, '${message}'\nRuntimeError: failed`, false],
      [`AssertionError: ${message}\nOSError: teardown`, false],
    ]) {
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', check], { input: output + '\n' });
      assert.equal(result.status === 0, success);
    }
  }
});
