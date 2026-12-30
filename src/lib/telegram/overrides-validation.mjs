/**
 * Early validation of --solve-overrides / --hive-overrides for the Telegram bot.
 *
 * Extracted from src/cli/telegram-bot.mjs, which had grown past the 1350-line
 * warning threshold that scripts/check-file-line-limits.sh enforces (issue
 * #1593, surfaced again by issue #2198). The solve and hive blocks were
 * near-identical copies of each other, so folding them into one parameterised
 * function removes the duplication as well as the lines.
 *
 * Behaviour is unchanged and pinned by tests/test-telegram-bot-dry-run.mjs and
 * tests/test-telegram-bot-configuration-isolation-links-notation.mjs, which
 * assert on the exact console output the caller prints.
 *
 * The function reports rather than exits: the caller owns the messages and the
 * exit code, which keeps this module testable in-process.
 */

import { parseArgsWithYargs } from './solve/command.mjs';
import { validateBranchInArgs } from '../github/repositories/branch.mjs';
import { extractIsolationFromArgs, isValidPerCommandIsolation } from './isolation.mjs';

/**
 * Parses `overrides` through the real yargs config of the target command, so an
 * unknown or malformed flag is rejected at bot startup rather than when the
 * first command spawns a session (issue #1209).
 *
 * @param {object} options
 * @param {string[]} options.overrides       Override arguments to validate.
 * @param {Function} options.createYargsConfig  The command's yargs config factory.
 * @param {Function} options.yargs           A yargs factory (bound to Links Notation).
 * @param {string} options.dummyUrl          Stand-in for the command's required positional.
 * @returns {Promise<{ok: true} | {ok: false, message: string}>}
 */
export const validateCommandOverrides = async ({ overrides, createYargsConfig, yargs, dummyUrl }) => {
  try {
    const { backend: overrideIsolation, filteredArgs } = extractIsolationFromArgs(overrides);
    if (overrideIsolation && !isValidPerCommandIsolation(overrideIsolation)) {
      throw new Error(`Invalid --isolation value '${overrideIsolation}'. Must be: screen, tmux, or docker`);
    }

    await parseArgsWithYargs([dummyUrl, ...filteredArgs], yargs, createYargsConfig);
    const overrideBranchError = validateBranchInArgs(filteredArgs);
    if (overrideBranchError) throw new Error(overrideBranchError);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error?.message || String(error) };
  }
};
