#!/usr/bin/env node
/** @hive-mind-test-suite default */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const verifier = readFileSync(new URL('../scripts/verify-docker-image.sh', import.meta.url), 'utf8');
const checkTool = verifier.match(/^check_tool\(\) \{\n[\s\S]*?^\}/m)?.[0];
const sdkmanCheck = verifier.match(/^check_tool "Rust"[^\n]*\n([\s\S]*?)^echo ""/m)?.[1];
assert.ok(checkTool, 'the image verifier defines a shared tool check');
assert.ok(sdkmanCheck, 'the image verifier checks SDKMAN after Rust');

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
