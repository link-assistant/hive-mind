import { DEFAULT_TOOL } from '../../agents/default-tool.mjs';
import { SHARE_GEOLOCATION_OPTION } from '../../prompts/geolocation-policy.mjs';
import { buildModelOptionDescription, defaultModels } from '../../../models/index.mjs';
import { parseCliArgumentsWithLino } from '../arguments.mjs';

export const TASK_TOOL_CHOICES = ['claude', 'codex', 'opencode', 'agent', 'gemini', 'qwen', 'antigravity'];

export function getDefaultTaskModel(tool) {
  return defaultModels[tool] || defaultModels[DEFAULT_TOOL];
}

export const createYargsConfig = yargsInstance =>
  yargsInstance
    .usage('Usage: task.mjs <task-description> [options]')
    .command('$0 <task-input>', 'Clarify, decompose, or split a task', yargs => {
      yargs.positional('task-input', {
        type: 'string',
        description: 'Issue URL for --split, or a task description for clarify/decompose mode',
      });
    })
    .option('clarify', {
      type: 'boolean',
      description: 'Enable clarification mode',
      default: true,
    })
    .option('decompose', {
      type: 'boolean',
      description: 'Enable decomposition mode',
      default: true,
    })
    .option('only-clarify', {
      type: 'boolean',
      description: 'Only run clarification mode',
      default: false,
    })
    .option('only-decompose', {
      type: 'boolean',
      description: 'Only run decomposition mode',
      default: false,
    })
    .option('split', {
      type: 'boolean',
      description: 'Split a GitHub, GitLab or Bitbucket issue into smaller issues',
      default: false,
    })
    .option('split-count', {
      type: 'number',
      description: 'Number of issues to split into',
      default: 2,
    })
    .option('share-geolocation', SHARE_GEOLOCATION_OPTION)
    .option('tool', {
      type: 'string',
      description: 'AI tool to use in read-only mode',
      choices: TASK_TOOL_CHOICES,
      default: DEFAULT_TOOL,
    })
    .option('model', {
      type: 'string',
      description: buildModelOptionDescription(),
      alias: 'm',
    })
    .option('isolation', {
      type: 'string',
      description: 'Isolation mode',
      choices: ['screen', 'none', 'docker'],
      default: 'docker',
    })
    .option('use-router', {
      type: 'boolean',
      description: '[EXPERIMENTAL] Route model traffic through the hive-mind-router sidecar instead of mounting AI credentials into the task container',
      default: false,
    })
    .option('tool-update', {
      type: 'boolean',
      description: 'Check for a newer version of the agentic CLI before starting the task. Use --no-tool-update to skip.',
      default: true,
    })
    .option('screen-name', {
      type: 'string',
      description: 'Screen session name when --isolation screen is used',
    })
    .option('dry-run', {
      type: 'boolean',
      description: 'Print planned split issues without creating or linking issues',
      default: false,
    })
    .option('verbose', {
      type: 'boolean',
      description: 'Enable verbose logging',
      alias: 'v',
      default: false,
    })
    .option('output-format', {
      type: 'string',
      description: 'Output format',
      alias: 'o',
      choices: ['text', 'json'],
      default: 'text',
    })
    .option('language', {
      type: 'string',
      description: 'Default language for both --ui-language and --work-language (en, ru, zh, hi). Defaults to detected system locale.',
      choices: ['en', 'ru', 'zh', 'hi'],
    })
    .option('ui-language', {
      type: 'string',
      description: 'Language for user-facing output (en, ru, zh, hi). Defaults to --language.',
      choices: ['en', 'ru', 'zh', 'hi'],
    })
    .option('work-language', {
      type: 'string',
      description: 'Working language passed to the AI tool (en, ru, zh, hi). Defaults to --language.',
      choices: ['en', 'ru', 'zh', 'hi'],
    })
    .check(argv => {
      if (!argv['task-input'] && !argv._[0]) {
        throw new Error('Please provide an issue URL or task description');
      }
      if (argv['only-clarify'] && argv['only-decompose']) {
        throw new Error('Cannot use both --only-clarify and --only-decompose at the same time');
      }
      if (argv.split && (argv['only-clarify'] || argv['only-decompose'])) {
        throw new Error('Cannot use --split with --only-clarify or --only-decompose');
      }
      if (argv.split && (!Number.isSafeInteger(argv['split-count']) || argv['split-count'] < 2)) {
        throw new Error('--split-count must be at least 2 and a safe integer');
      }
      if (argv['only-clarify']) argv.decompose = false;
      if (argv['only-decompose']) argv.clarify = false;
      if (argv.split) {
        argv.clarify = false;
        argv.decompose = false;
      }
      return true;
    })
    .parserConfiguration({
      'boolean-negation': true,
    })
    .strict()
    .help('h')
    .alias('h', 'help');

export const parseTaskArguments = (argv = process.argv) =>
  parseCliArgumentsWithLino({
    argv,
    commandName: 'task',
    createYargsConfig,
    positionalAliases: ['task-input'],
  });
