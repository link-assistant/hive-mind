#!/usr/bin/env node

/**
 * Shared runner for the `configure-claude` bin command. Applies or verifies
 * the quiet Claude Code defaults in a target `settings.json` by reusing the
 * canonical maps and idempotent merge helpers from:
 *   - src/lib/agents/claude/quiet-config.mjs (quiet env + settings + attribution
 *     + permissions)
 *   - src/lib/prompts/useless-tools.mjs      (disallowedTools block-list)
 *
 * See issues #1627 and #1642.
 */

import { parseClaudeSettings } from './settings-file.mjs';
import { readRegularFileText } from '../../config/regular-file.mjs';

import { REQUIRED_CLAUDE_QUIET_ENV, REQUIRED_CLAUDE_QUIET_SETTINGS, REQUIRED_CLAUDE_QUIET_ATTRIBUTION, REQUIRED_CLAUDE_QUIET_PERMISSIONS, ensureClaudeQuietConfig, resolveClaudeSettingsPath } from './quiet-config.mjs';
import { CLAUDE_PROMPT_CACHE_DEFAULTS, isClaudePromptCacheTtl } from './prompt-cache.mjs';
import { parseCliArgumentsWithLino } from '../../cli/arguments.mjs';
import { buildDisallowedToolsList, ensureDisallowedToolsInSettings } from '../../prompts/useless-tools.mjs';

export const resolveSettingsPath = resolveClaudeSettingsPath;

export const createConfigureClaudeYargsConfig = yargsInstance =>
  yargsInstance
    .usage('Usage: configure-claude [options]')
    .option('settings-path', {
      type: 'string',
      description: 'Path to settings.json',
      alias: 's',
    })
    .option('verify', {
      type: 'boolean',
      description: 'Report configuration status without writing',
      default: false,
    })
    .option('help', {
      type: 'boolean',
      description: 'Show this help and exit',
      alias: 'h',
      default: false,
    })
    .help(false)
    .version(false)
    .strict();

export const parseConfigureClaudeArgs = argv => {
  const help = argv.includes('--help') || argv.includes('-h');
  const parsed = parseCliArgumentsWithLino({
    argv: argv.filter(arg => arg !== '--help' && arg !== '-h'),
    commandName: 'configure-claude',
    createYargsConfig: createConfigureClaudeYargsConfig,
    lenv: { enabled: false },
    getenv: { enabled: false },
  });
  const selected = parsed.settingsPath ?? parsed['settings-path'];
  if (selected !== undefined && (typeof selected !== 'string' || !selected.trim())) throw new Error('Provide exactly one non-empty --settings-path value.');
  return {
    settingsPath: selected ?? null,
    verify: parsed.verify === true,
    help,
  };
};

export const CONFIGURE_CLAUDE_HELP = `Usage: configure-claude [options]

Apply or verify Hive-Mind's quiet, deterministic Claude Code defaults in
a target ~/.claude/settings.json (env vars, settings, attribution,
permissions.defaultMode, and the disallowedTools block-list).

Options:
  -s, --settings-path <path>  Path to settings.json (default: ~/.claude/settings.json)
      --verify                Report configuration status without writing; exit 1 if incorrect
  -h, --help                  Show this help and exit

Examples:
  configure-claude                           # apply defaults to ~/.claude/settings.json
  configure-claude --verify                  # check only, non-zero exit if drift detected
  configure-claude -s /home/box/.claude/settings.json
`;

const isPlainObject = value => value && typeof value === 'object' && !Array.isArray(value);

export const verifyConfigureClaude = async ({ settingsPath } = {}) => {
  const resolvedPath = resolveSettingsPath(settingsPath);
  const settings = parseClaudeSettings(await readRegularFileText(resolvedPath));
  const missing = {
    file: settings === null,
    settings: [],
    env: [],
    attribution: [],
    permissions: [],
    disallowedTools: [],
  };
  const current = settings || {};
  for (const [key, value] of Object.entries(REQUIRED_CLAUDE_QUIET_SETTINGS)) {
    if (current[key] !== value) missing.settings.push(key);
  }
  for (const key of Object.keys(CLAUDE_PROMPT_CACHE_DEFAULTS)) {
    if (!isClaudePromptCacheTtl(current[key])) missing.settings.push(key);
  }
  const envSection = isPlainObject(current.env) ? current.env : {};
  for (const [key, value] of Object.entries(REQUIRED_CLAUDE_QUIET_ENV)) {
    if (envSection[key] !== value) missing.env.push(key);
  }
  const attributionSection = isPlainObject(current.attribution) ? current.attribution : {};
  for (const [key, value] of Object.entries(REQUIRED_CLAUDE_QUIET_ATTRIBUTION)) {
    if (attributionSection[key] !== value) missing.attribution.push(key);
  }
  const permissionsSection = isPlainObject(current.permissions) ? current.permissions : {};
  for (const [key, value] of Object.entries(REQUIRED_CLAUDE_QUIET_PERMISSIONS)) {
    if (permissionsSection[key] !== value) missing.permissions.push(key);
  }
  const existingDisallowed = Array.isArray(current.disallowedTools) ? current.disallowedTools : [];
  for (const required of buildDisallowedToolsList()) {
    if (!existingDisallowed.includes(required)) missing.disallowedTools.push(required);
  }
  const ok = !missing.file && missing.settings.length === 0 && missing.env.length === 0 && missing.attribution.length === 0 && missing.permissions.length === 0 && missing.disallowedTools.length === 0;
  return { ok, path: resolvedPath, missing };
};

export const runConfigureClaude = async ({ settingsPath, log } = {}) => {
  const resolvedPath = resolveSettingsPath(settingsPath);
  const logger = log || (async line => console.log(line));
  const quietResult = await ensureClaudeQuietConfig({ settingsPath: resolvedPath, log: logger });
  const disallowedResult = await ensureDisallowedToolsInSettings({ settingsPath: resolvedPath, log: logger });
  if (!(await verifyConfigureClaude({ settingsPath: resolvedPath })).ok) throw new Error('Claude configuration changed before final verification. Check settings before retrying.');
  return { quietResult, disallowedResult, path: resolvedPath };
};

export const formatVerifyReport = ({ ok, path: resolvedPath, missing }) => {
  if (ok) {
    return `✅ Quiet Claude Code configuration is up to date in ${resolvedPath}`;
  }
  const sections = [];
  if (missing.file) sections.push('  - settings.json missing');
  if (missing.settings.length) sections.push(`  - settings: ${missing.settings.join(', ')}`);
  if (missing.env.length) sections.push(`  - env: ${missing.env.join(', ')}`);
  if (missing.attribution.length) sections.push(`  - attribution: ${missing.attribution.join(', ')}`);
  if (missing.permissions.length) sections.push(`  - permissions: ${missing.permissions.join(', ')}`);
  if (missing.disallowedTools.length) sections.push(`  - disallowedTools: ${missing.disallowedTools.join(', ')}`);
  return `❌ Quiet Claude Code configuration drift detected in ${resolvedPath}\n${sections.join('\n')}`;
};
