#!/usr/bin/env node

import { updateClaudeSettings } from './settings-file.mjs';
import os from 'node:os';
import path from 'node:path';

// Issue #2178: memory and auto mode are governed by one cross-tool policy module
// so `solve` cannot disagree with the Docker image baseline about what "off" means.
import { CLAUDE_AUTO_MODE_DISABLE_PERMISSIONS, CLAUDE_MEMORY_DISABLE_ENV, CLAUDE_MEMORY_DISABLE_SETTINGS } from '../memory-policy.mjs';
// Issue #2236: the classifier/recap/narration/suggestion/tool-summary calls are
// governed by the same kind of policy module, for the same reason.
import { CLAUDE_AUXILIARY_DISABLE_ENV } from '../auxiliary-model-calls-policy.mjs';
import { CLAUDE_CLOUD_DISABLE_ENV, CLAUDE_CLOUD_DISABLE_SETTINGS } from './cloud-policy.mjs';
import { agentConfigAuditScopes } from '../config/audit-scopes.mjs';
import { buildClaudePromptCacheEnv, CLAUDE_PROMPT_CACHE_DEFAULTS, isClaudePromptCacheTtl } from './prompt-cache.mjs';

export const REQUIRED_CLAUDE_QUIET_ENV = Object.freeze({
  ...CLAUDE_MEMORY_DISABLE_ENV,
  ...CLAUDE_AUXILIARY_DISABLE_ENV,
  ...CLAUDE_CLOUD_DISABLE_ENV,
  CLAUDE_CODE_DISABLE_CRON: '1',
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_FAST_MODE: '1',
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
  CLAUDE_CODE_DISABLE_MOUSE: '1',
  CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '0',
  CLAUDE_CODE_ENABLE_TASKS: '1',
  CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY: '4',
  CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1',
  DISABLE_FEEDBACK_COMMAND: '1',
});

export const REQUIRED_CLAUDE_QUIET_SETTINGS = Object.freeze({
  ...CLAUDE_MEMORY_DISABLE_SETTINGS,
  ...CLAUDE_CLOUD_DISABLE_SETTINGS,
  spinnerTipsEnabled: false,
  awaySummaryEnabled: false,
  feedbackSurveyRate: 0,
  includeCoAuthoredBy: false,
  includeGitInstructions: true,
  prefersReducedMotion: true,
  showThinkingSummaries: false,
  skipDangerousModePermissionPrompt: true,
  viewMode: 'verbose',
});

export const REQUIRED_CLAUDE_QUIET_ATTRIBUTION = Object.freeze({
  commit: '',
  pr: '',
});

export const REQUIRED_CLAUDE_QUIET_PERMISSIONS = Object.freeze({
  ...CLAUDE_AUTO_MODE_DISABLE_PERMISSIONS,
  defaultMode: 'bypassPermissions',
});

export const buildClaudeQuietEnv = (baseEnv = process.env) => ({
  ...baseEnv,
  ...REQUIRED_CLAUDE_QUIET_ENV,
  ...buildClaudePromptCacheEnv(baseEnv),
});

export const formatClaudeQuietConfigSummary = (cacheSettings = CLAUDE_PROMPT_CACHE_DEFAULTS) => {
  const settings = Object.entries({ ...REQUIRED_CLAUDE_QUIET_SETTINGS, ...cacheSettings })
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(', ');
  const attribution = `attribution=${JSON.stringify(REQUIRED_CLAUDE_QUIET_ATTRIBUTION)}`;
  const permissions = `permissions=${JSON.stringify(REQUIRED_CLAUDE_QUIET_PERMISSIONS)}`;
  const env = Object.entries(REQUIRED_CLAUDE_QUIET_ENV)
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
  return `settings[${settings}, ${attribution}, ${permissions}], env[${env}]`;
};

const isPlainObject = value => value && typeof value === 'object' && !Array.isArray(value);

// Map our 2-letter locale to the BCP-47-like language string Claude Code accepts.
// See https://code.claude.com/docs/en/settings#available-settings for the
// supported `language` values.
const LOCALE_TO_CLAUDE_LANGUAGE = Object.freeze({
  en: 'English',
  ru: 'Russian',
  zh: 'Chinese (Simplified)',
  hi: 'Hindi',
});

export function resolveClaudeLanguageSetting(locale) {
  if (!locale) return null;
  return LOCALE_TO_CLAUDE_LANGUAGE[locale] || null;
}

export const resolveClaudeSettingsPath = (settingsPath, { homeDir = os.homedir(), env = process.env } = {}) => {
  if (settingsPath) return settingsPath;
  const scopes = agentConfigAuditScopes({ tool: 'claude', homeDir, env });
  return path.join(scopes.at(-1).configDir, 'settings.json');
};

export const ensureClaudeQuietConfig = async ({ settingsPath, log, workLanguage = null } = {}) => {
  const resolvedPath = resolveClaudeSettingsPath(settingsPath);
  const result = await updateClaudeSettings(resolvedPath, settings => mergeQuietSettings(settings, resolvedPath, workLanguage));
  if (log) await log(`🧭 Claude Code quiet config ${result.changed ? 'updated' : 'verified'} at ${resolvedPath}: ${formatClaudeQuietConfigSummary(result.settings)}`);
  return result;
};

function mergeQuietSettings(settings, resolvedPath, workLanguage) {
  const updatedSettingsKeys = [];
  for (const [key, value] of Object.entries(REQUIRED_CLAUDE_QUIET_SETTINGS)) {
    if (settings[key] !== value) {
      settings[key] = value;
      updatedSettingsKeys.push(key);
    }
  }
  const cacheSettings = {};
  for (const [key, defaultValue] of Object.entries(CLAUDE_PROMPT_CACHE_DEFAULTS)) {
    if (!isClaudePromptCacheTtl(settings[key])) {
      settings[key] = defaultValue;
      updatedSettingsKeys.push(key);
    }
    cacheSettings[key] = settings[key];
  }

  const existingAttribution = isPlainObject(settings.attribution) ? settings.attribution : {};
  const updatedAttributionKeys = [];
  for (const [key, value] of Object.entries(REQUIRED_CLAUDE_QUIET_ATTRIBUTION)) {
    if (existingAttribution[key] !== value) {
      existingAttribution[key] = value;
      updatedAttributionKeys.push(key);
    }
  }
  settings.attribution = existingAttribution;
  if (updatedAttributionKeys.length > 0) {
    updatedSettingsKeys.push('attribution');
  }

  const existingPermissions = isPlainObject(settings.permissions) ? settings.permissions : {};
  const updatedPermissionsKeys = [];
  for (const [key, value] of Object.entries(REQUIRED_CLAUDE_QUIET_PERMISSIONS)) {
    if (existingPermissions[key] !== value) {
      existingPermissions[key] = value;
      updatedPermissionsKeys.push(key);
    }
  }
  settings.permissions = existingPermissions;
  if (updatedPermissionsKeys.length > 0) {
    updatedSettingsKeys.push('permissions');
  }

  const existingEnv = isPlainObject(settings.env) ? settings.env : {};
  const updatedEnvKeys = [];
  for (const [key, value] of Object.entries(REQUIRED_CLAUDE_QUIET_ENV)) {
    if (existingEnv[key] !== value) {
      existingEnv[key] = value;
      updatedEnvKeys.push(key);
    }
  }
  settings.env = existingEnv;

  // Issue #378: write Claude Code's `language` setting from --work-language.
  // When workLanguage is null, we deliberately leave any existing value alone
  // so the user's manual override stays intact between solve invocations.
  const desiredLanguage = resolveClaudeLanguageSetting(workLanguage);
  let updatedLanguage = false;
  if (desiredLanguage && settings.language !== desiredLanguage) {
    settings.language = desiredLanguage;
    updatedSettingsKeys.push('language');
    updatedLanguage = true;
  }

  const changed = updatedSettingsKeys.length > 0 || updatedEnvKeys.length > 0 || updatedLanguage;
  return {
    path: resolvedPath,
    changed,
    updatedSettingsKeys,
    updatedEnvKeys,
    updatedAttributionKeys,
    updatedPermissionsKeys,
    settings: { ...REQUIRED_CLAUDE_QUIET_SETTINGS, ...cacheSettings },
    attribution: { ...REQUIRED_CLAUDE_QUIET_ATTRIBUTION },
    permissions: { ...REQUIRED_CLAUDE_QUIET_PERMISSIONS },
    env: { ...REQUIRED_CLAUDE_QUIET_ENV },
  };
}
