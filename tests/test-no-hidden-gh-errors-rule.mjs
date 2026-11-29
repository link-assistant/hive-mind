#!/usr/bin/env node
/**
 * Issue #4193: `gh-rate-limit/no-hidden-gh-errors` flags gh commands that throw
 * away their error output, which hid rate limits from the retry loop.
 */

import { RuleTester } from 'eslint';
import noHiddenGhErrors, { findHiddenGhErrors } from '../eslint-rules/no-hidden-gh-errors.mjs';
import assert from 'node:assert/strict';

RuleTester.setDefaultConfig({
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
});

const ruleTester = new RuleTester();
const hidden = suffix => ({ messageId: 'hiddenGhErrors', data: { suffix } });

ruleTester.run('no-hidden-gh-errors', noHiddenGhErrors, {
  valid: [
    // Quiet but not discarded: the retry loop still reads stderr.
    { code: 'const r = await $(QUIET_PROBE)`gh repo view ${fork} --json name`;' },
    { code: 'const r = await quietProbe($)`gh api repos/${o}/${r}/readme`;' },
    // `2>&1` moves stderr into stdout, which isRateLimitError reads too.
    { code: 'const r = await $`gh api repos/${o}/${r}/issues/${n} --jq .title 2>&1`;' },
    { code: "const { stdout } = await exec('gh api /user/repository_invitations --paginate');" },
    // Not a gh command.
    { code: 'const r = await $`git ls-remote origin 2>/dev/null || true`;' },
    { code: "const r = await exec('which gh 2>/dev/null');" },
    // Escape marker with a reason.
    { code: '// gh-stderr-ok: fixture only\nconst cmd = "gh auth status 2>/dev/null";' },
  ],
  invalid: [
    {
      code: 'const r = await $`gh repo view ${fork} --json name 2>/dev/null`;',
      errors: [hidden('2>/dev/null')],
    },
    {
      code: 'const { stdout } = await exec(\'gh api /user/memberships/orgs --paginate 2>/dev/null || echo "[]"\');',
      errors: [hidden('2>/dev/null')],
    },
    {
      code: 'const r = await exec(`gh api repos/${o}/${r}/labels/ready || echo ""`);',
      errors: [hidden('|| echo')],
    },
    {
      code: 'await $`gh repo delete ${name} --yes || true`;',
      errors: [hidden('|| true')],
    },
    {
      code: "execSync('gh auth status >/dev/null 2>&1');",
      errors: [hidden('>/dev/null 2>&1')],
    },
    {
      // gh-stderr-ok: rule fixture, never executed
      code: "execSync('GH_TOKEN=x gh api user &>/dev/null');",
      errors: [hidden('&>/dev/null')],
    },
    // A marker without a reason does not count.
    {
      code: '// gh-stderr-ok:\nconst cmd = "gh auth status 2>/dev/null";',
      errors: [hidden('2>/dev/null')],
    },
  ],
});

// The strings below are rule input, never executed.
// github-retry-ok: rule fixture, never executed
assert.equal(findHiddenGhErrors('gh api rate_limit'), null);
// github-retry-ok: rule fixture, never executed
assert.equal(findHiddenGhErrors('gh api rate_limit 2>&1'), null);
assert.equal(findHiddenGhErrors('echo hi 2>/dev/null; gh api user'), null, 'the suffix must follow the gh command');
// gh-stderr-ok: rule fixture, never executed
assert.equal(findHiddenGhErrors('cd x && gh pr view 1 || :'), '|| :');
assert.equal(findHiddenGhErrors(null), null);

console.log('✅ no-hidden-gh-errors rule tests passed');
