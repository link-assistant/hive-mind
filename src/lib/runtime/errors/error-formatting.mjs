#!/usr/bin/env node

/**
 * Shared fatal-error formatting (issue #2092).
 *
 * The failing `/fix --ci-cd` runs printed exactly one line:
 *
 *   ❌ Failed to import module from '/home/box/.../command-stream-v-latest/src/$.mjs'.
 *
 * because the entry points did `console.error(\`❌ ${error.message}\`)`. Everything
 * that would have identified the problem — the `SyntaxError` in `error.cause`,
 * the stack showing which module triggered the load — was discarded, so the
 * first investigation had to guess. This helper keeps the one-line summary but
 * appends the cause chain, and the full stacks when verbose output is enabled.
 */

import { sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { stringifyErrorValue } from './error-text.mjs';

const MAX_CAUSE_DEPTH = 5;

/**
 * @param {unknown} error - the thrown value.
 * @param {object} [options]
 * @param {boolean} [options.verbose] - include stacks; defaults to the
 *   `HIVE_MIND_VERBOSE` / `VERBOSE` environment variables.
 * @returns {string} a multi-line, human-readable rendering of the error.
 */
export const formatFatalError = (error, options = {}) => {
  const verbose = options.verbose ?? /^(?:1|true|yes|on)$/i.test((process.env.HIVE_MIND_VERBOSE || process.env.VERBOSE || '').trim());
  const lines = [`❌ ${describe(error)}`];

  let current = read(error, 'cause');
  for (let depth = 0; current && depth < MAX_CAUSE_DEPTH; depth++) {
    lines.push(`   Caused by: ${describe(current)}`);
    if (verbose) appendStack(lines, current);
    current = read(current, 'cause');
  }

  if (verbose) appendStack(lines, error);
  return sanitizeTerminalText(lines.join('\n'));
};

// SDK error fields (including stack) can be lazy getters. A broken field
// must not hide the rest of the diagnostic or trigger another fatal error.
export { read as readErrorField };
function read(value, key) {
  try {
    return value?.[key];
  } catch {
    return undefined;
  }
}

const describe = value => {
  if (value === null || typeof value !== 'object') return String(value);
  const name = read(value, 'name') || read(read(value, 'constructor'), 'name');
  const message = read(value, 'message');
  const code = read(value, 'code');
  const detail = typeof message === 'string' && message ? message : stringifyErrorValue(value, { maxLength: Infinity, fallback: '[unreadable error]' });
  return `${typeof name === 'string' ? name : 'Error'}: ${detail}${typeof code === 'string' || typeof code === 'number' ? ` (code: ${code})` : ''}`;
};

function appendStack(lines, value) {
  const stack = read(value, 'stack');
  if (typeof stack === 'string') lines.push(indent(stack));
}

const indent = text =>
  String(text)
    .split('\n')
    .map(line => `     ${line}`)
    .join('\n');
