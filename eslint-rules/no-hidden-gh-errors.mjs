/**
 * ESLint rule: a `gh` command must not throw away its own error output.
 *
 * Issue #4193. Every `gh` call already runs under the shared retry loop
 * (`no-direct-gh-exec`), and that loop recognises a spent quota by reading the
 * failure text (`isRateLimitError` reads message, stderr and stdout). Shell
 * suffixes such as
 *
 *   gh repo view owner/repo --json name 2>/dev/null
 *   gh api /user/repository_invitations --paginate 2>/dev/null || echo "[]"
 *
 * remove that text before the loop sees it: the rate-limited call looks like a
 * plain failure ("no fork", "no invitations", "label missing"), nothing waits
 * for the reset, and the caller acts on a wrong answer.
 *
 * Fixes:
 *   - keep the output out of the log without discarding it: `$(QUIET_PROBE)` /
 *     `quietProbe($)` (src/quiet-probe.lib.mjs), or `exec`, which captures stderr;
 *   - check `result.code` (or catch the error) in JavaScript instead of `|| echo`.
 *   - `2>&1` is fine: the text moves to stdout, which the loop reads too.
 *
 * A deliberate exception: `// gh-stderr-ok: <reason>` on or above the line.
 */

import { hasReasonedMarker } from './hive-rule-support.mjs';

export const ESCAPE_MARKER = 'gh-stderr-ok';

/** `gh <subcommand>` in command position (start, after a separator, or after `VAR=value`). */
const GH_COMMAND = /(?:^|[;&|(]|\s)gh\s+[a-z][\w-]*/;

/**
 * Suffixes that discard or replace gh's error output. `2>&1` is not one of them.
 * The keys are the labels shown in the report.
 */
const HIDING_PATTERNS = [
  ['2>/dev/null', /(?:^|[^&\d])2>\s*\/dev\/null/],
  ['&>/dev/null', /&>\s*\/dev\/null/],
  ['>/dev/null 2>&1', />\s*\/dev\/null\s+2>&1/],
  ['|| echo', /\|\|\s*echo\b/],
  ['|| true', /\|\|\s*true\b/],
  ['|| :', /\|\|\s*:(?:\s|$)/],
];

const PLACEHOLDER = '\u0000';

const textOf = node => {
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : null;
  if (node.type === 'TemplateLiteral') return node.quasis.map(q => q.value.cooked ?? q.value.raw).join(PLACEHOLDER);
  return null;
};

/**
 * The hiding suffix of the first `gh` command in `text` that has one, or null.
 *
 * @param {string} text
 * @returns {string|null}
 */
export const findHiddenGhErrors = text => {
  if (typeof text !== 'string') return null;
  const match = GH_COMMAND.exec(text);
  if (!match) return null;
  const rest = text.slice(match.index);
  for (const [label, pattern] of HIDING_PATTERNS) {
    if (pattern.test(rest)) return label;
  }
  return null;
};

export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow `gh` command strings that discard their error output (`2>/dev/null`, `|| echo`), which hides rate limits from the GitHub retry loop. See issue #4193.',
      category: 'Possible Errors',
      recommended: true,
    },
    messages: {
      hiddenGhErrors: "`{{suffix}}` hides this gh command's error output, so the GitHub retry loop cannot tell a spent rate limit from a real failure and does not wait for the reset (issue #4193). Keep the output quiet with `$(QUIET_PROBE)`/`quietProbe($)` or `exec` (both capture stderr) and check the exit code in JavaScript. For a deliberate exception add `// gh-stderr-ok: <reason>`.",
    },
    schema: [],
  },

  create(context) {
    const sourceCode = context.sourceCode || context.getSourceCode();
    const check = node => {
      // A template inside a template is reached on its own.
      const suffix = findHiddenGhErrors(textOf(node));
      if (!suffix) return;
      if (hasReasonedMarker(sourceCode, node, ESCAPE_MARKER)) return;
      context.report({ node, messageId: 'hiddenGhErrors', data: { suffix } });
    };
    return { Literal: check, TemplateLiteral: check };
  },
};
