/**
 * Shared parsing helpers for Telegram solve commands.
 *
 * Keeps /solve aliases and argument normalization testable without loading the
 * full Telegram bot entry point.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/525
 * @see https://github.com/link-assistant/hive-mind/issues/1618
 */

import { normalizeCliArgs, optionEnd } from '../../cli/argument-normalization.mjs';
import { enhanceUnknownArgumentError } from '../../cli/option-suggestions.mjs';
import { enhanceArgumentError } from '../../runtime/errors/input-diagnostics.mjs';
import { getTelegramCommandArgumentsText, isTelegramCommandArgumentSeparator, parseTelegramCommandPrefix } from '../messages/telegram-command-text.mjs';

export const TOOL_SOLVE_COMMAND_ALIASES = Object.freeze({
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  agent: 'agent',
  qwen: 'qwen',
  gemini: 'gemini',
  antigravity: 'antigravity',
  agy: 'antigravity',
});

export const SOLVE_COMMAND_NAMES = Object.freeze(['solve', 'do', 'continue', ...Object.keys(TOOL_SOLVE_COMMAND_ALIASES)]);

export function parseCommandArgs(text) {
  const argsText = getTelegramCommandArgumentsText(text);

  if (!argsText.trim()) {
    return [];
  }

  const args = [];
  let currentArg = '';
  let inQuotes = false;
  let quoteChar = null;

  for (const char of argsText) {
    if ((char === '"' || char === "'") && !inQuotes) {
      inQuotes = true;
      quoteChar = char;
    } else if (char === quoteChar && inQuotes) {
      inQuotes = false;
      quoteChar = null;
    } else if (isTelegramCommandArgumentSeparator(char) && !inQuotes) {
      if (currentArg) {
        args.push(currentArg);
        currentArg = '';
      }
    } else {
      currentArg += char;
    }
  }

  if (currentArg) {
    args.push(currentArg);
  }

  return normalizeCliArgs(args);
}

function toCamelCaseOptionName(name) {
  return name.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}

export function getYargsPositionalArg(argv, positionalNames = []) {
  if (!argv || typeof argv !== 'object') return null;

  for (const name of positionalNames) {
    const aliases = [name, toCamelCaseOptionName(name)];
    for (const alias of aliases) {
      if (typeof argv[alias] === 'string' && argv[alias].trim()) return argv[alias];
    }
  }

  if (Array.isArray(argv._)) {
    return argv._.find(value => typeof value === 'string' && value.trim()) || null;
  }

  return null;
}

export async function parseArgsWithYargs(args, yargsFactory, createYargsConfig) {
  // The parser's fail hook owns diagnostics. Muting process.stderr across
  // await can suppress unrelated workers and leave stderr muted after overlap.
  let parser = null;
  try {
    parser = createYargsConfig(yargsFactory());
    parser
      .exitProcess(false)
      .showHelpOnFail(false)
      .fail((msg, err) => {
        throw err || new Error(msg || 'Invalid arguments');
      });
    return await parser.parse(args);
  } catch (error) {
    throw enhanceArgumentError(enhanceUnknownArgumentError(error, parser), args);
  }
}

export async function getFirstParsedPositionalArg(args, yargsFactory, createYargsConfig, positionalNames = []) {
  try {
    return getYargsPositionalArg(await parseArgsWithYargs(args, yargsFactory, createYargsConfig), positionalNames);
  } catch {
    return null;
  }
}

export function moveArgumentToFront(args, target, normalize = value => value) {
  if (!target) return [...args];
  const normalizedTarget = normalize(target);
  const index = args.findIndex(arg => normalize(arg) === normalizedTarget);
  if (index < 0) return [normalizedTarget, ...args];
  return [normalizedTarget, ...args.slice(0, index), ...args.slice(index + 1)];
}

export function getSolveCommandNameFromText(text) {
  if (!text || typeof text !== 'string') {
    return null;
  }

  const firstLine = text.split('\n')[0].trim();
  return parseTelegramCommandPrefix(firstLine)?.command || null;
}

export function getSolveToolAliasFromText(text) {
  const command = getSolveCommandNameFromText(text);
  return command ? TOOL_SOLVE_COMMAND_ALIASES[command] || null : null;
}

export function applySolveToolAlias(args, toolAlias) {
  if (!toolAlias || args.length === 0) {
    return args;
  }

  const filteredArgs = [];
  const end = optionEnd(args);

  for (let i = 0; i < end; i++) {
    const arg = args[i];

    if (arg === '--tool') {
      if (i + 1 < end && !args[i + 1].startsWith('--')) {
        i++;
      }
      continue;
    }

    if (arg.startsWith('--tool=')) {
      continue;
    }

    filteredArgs.push(arg);
  }

  return [...filteredArgs, '--tool', toolAlias, ...args.slice(end)];
}
