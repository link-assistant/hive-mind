import { readTaskConfig, writeTaskConfig } from './task-config-file.mjs';
import { agentLimit, applyAgentLimit } from './agent-limit.mjs';
import { readIssueRequirementSegments } from '../../github/issues/requirements.mjs';
import { commandOutput } from '../../runtime/errors/transient-errors.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
/**
 * Repository-scoped Codex capability preflight (issue #2074).
 *
 * Explicit plugin and Agent Skill requirements are discovered from the issue
 * before `codex exec`. Required marketplace plugins are installed into a
 * fresh task CODEX_HOME, leaving the operator's global state and target repository
 * untouched.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

import { CODEX_PLUGIN_CLI, buildPluginCachePath as buildAgentPluginCachePath, buildPluginPayloadRepairs, pluginIdParts, readMaterializedPluginSkills as readAgentMaterializedPluginSkills, repairPluginPayloads } from '../plugin-cache.mjs';
import { AGENTS_MD_FILENAMES, CLAUDE_MD_FILENAME } from '../agents-md-claude-support.mjs';
import { REPOSITORY_SKILL_DIRECTORIES, parseModelVisibleSkillCatalog, validateModelVisibleSkillCatalog } from './skill-catalog.mjs';
import { REPOSITORY_CODEX_CONFIG, applyRepositoryCodexConfig, disableScopedCodexSkills, isCodexSystemSkillsEnabled, readRepositoryCodexConfig } from './repository-config.mjs';
import { describeScopedCodexSessions, shareScopedCodexSessions } from './sessions.mjs';
import { createCodexTaskScopeAllocator, dockerCodexExecutionHome } from './task-scope.mjs';
import { readCanonicalCodexAuth, selectedCodexAuthHome } from './canonical-auth.mjs';
import { isStockCodexAllowed, verifyNativeCodexCommand } from '../native/native-codex-command.mjs';
import { codexStatePaths, isRoutedCodex, linkCodexTaskAudit, linkCodexTaskAuth, prepareCodexOperatorAuth } from '../../../codex-state/shared.mjs';
import { createCodexStorageScope } from '../../../codex-state/scope.mjs';
import { CODEX_MEMORY_DISABLE_FEATURES } from '../memory-policy.mjs';
import { CODEX_GLOBAL_INSTRUCTION_KEYS } from '../config/audit-codex.mjs';

export { buildCodexCapabilityStatePath, buildCodexTaskScopeNamespace } from './task-scope.mjs';

const execFileAsync = promisify(execFile);
const REQUIREMENT_WORDS = /\b(?:depend(?:s|ency)?|install|invoke|mandatory|must|need(?:ed|s)?|preflight|required?|requires|us(?:e|es|ing))\b/i;
const NEGATED_REQUIREMENT = /\b(?:does\s+not\s+require|not\s+required|optional)\b/i;
// `(?!\.[a-z])` keeps email addresses and hostnames (`ops@example.com`) out of
// the plugin selector space.
const PLUGIN_SELECTOR = /\b([a-z0-9][a-z0-9-]*@[a-z0-9][a-z0-9-]*(?:-remote)?)\b(?!\.[a-z])/gi;
const NAMESPACED_SKILL = /\b([a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*)\b/gi;
const EXPLICIT_BARE_SKILL = /\$([a-z0-9][a-z0-9-]*)|`([a-z0-9][a-z0-9-]*)`\s+(?:agent\s+)?skill/gi;
// Issue #2102: `us(?:e|ing)` covers the imperative form (`Use \`ns:skill\``) and
// the participle a repository AGENTS.md uses for the same instruction
// (`Execute approved plans in an isolated worktree using \`ns:skill\``).
const CAPABILITY_PREFIX = /\b(?:depend(?:s|ed)?\s+on|install|invoke|must\s+(?:install|invoke|use)|need(?:ed|s)?(?:\s+to)?(?:\s+(?:install|invoke|use))?|require(?:d|s)?(?:\s+to)?(?:\s+(?:install|invoke|use))?|us(?:e|ing))\s+(?:(?:the|an?)\s+)?(?:(?:agent\s+)?skill\s+)?(?:named\s+)?[`$]?$/i;
const CAPABILITY_SUFFIX = /^`?\s+(?:agent\s+)?(?:skill|capability)\b/i;
const STRUCTURED_DATA_VALUES = new Set(['array', 'boolean', 'false', 'integer', 'null', 'number', 'object', 'string', 'true']);

// Issue #2077: a capability name must contain at least one letter.
//
// The Agent Skills specification (agentskills.io/specification) allows a
// leading digit — `3d-rendering` is a legal skill name — so requiring a leading
// letter would be stricter than the spec. Requiring only that *some* letter is
// present stays spec-compliant while rejecting the purely numeric prose tokens
// the requirement regexes otherwise capture: aspect ratios (`16:9`), clock
// times (`9:30`), host ports (`localhost:3000`), version selectors (`node@20`)
// and currency amounts (`$100`).
//
// Charset follows the spec for skills (`a-z`, `0-9`, `-`) plus the underscore
// that codex-rs `validate_plugin_segment` accepts for plugin and marketplace
// segments.
const CAPABILITY_TOKEN = /^(?=[a-z0-9_-]*[a-z])[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/u;

// Prose and markdown routinely produce `word:word` and `$word` tokens that are
// never capability references. Excluding them keeps a heuristic scan of free
// text from inventing requirements.
const PROSE_TOKENS = new Set(['agent', 'caution', 'codex', 'default', 'error', 'example', 'file', 'fixme', 'format', 'home', 'http', 'https', 'id', 'important', 'input', 'key', 'line', 'name', 'nb', 'note', 'output', 'path', 'ref', 'required', 'see', 'skill', 'the', 'tip', 'todo', 'type', 'url', 'usage', 'value', 'warning']);

const isCapabilityToken = value => CAPABILITY_TOKEN.test(value) && !PROSE_TOKENS.has(value);

const skillParts = skill => {
  const separator = skill.indexOf(':');
  return separator === -1 ? { namespace: null, name: skill } : { namespace: skill.slice(0, separator), name: skill.slice(separator + 1) };
};

const hasExplicitCapabilityContext = (line, match) => {
  const before = line.slice(0, match.index);
  const after = line.slice(match.index + match[0].length);
  if (CAPABILITY_SUFFIX.test(after) || before.endsWith('$')) return true;
  const value = match[1].slice(match[1].indexOf(':') + 1).toLowerCase();
  return !STRUCTURED_DATA_VALUES.has(value) && CAPABILITY_PREFIX.test(before);
};

const hasExplicitPluginContext = (line, match) => {
  const before = line.slice(0, match.index);
  const after = line.slice(match.index + match[0].length);
  const marketplace = match[1].slice(match[1].indexOf('@') + 1);
  return /(?:^|-)(?:bundled|curated|marketplace|remote)(?:-|$)/iu.test(marketplace) || /\bplugin\s+[`$]?$/iu.test(before) || /^`?\s+plugin\b/iu.test(after);
};

export function isCapabilityName(value) {
  const token = String(value || '').toLowerCase();
  const separator = /[:@]/u.exec(token);
  if (!separator) return isCapabilityToken(token);
  const [left, right] = [token.slice(0, separator.index), token.slice(separator.index + 1)];
  // A qualified reference only needs its own halves to be well formed; a prose
  // word such as `note` is meaningless alone but valid as `note:taking`.
  return CAPABILITY_TOKEN.test(left) && CAPABILITY_TOKEN.test(right) && !PROSE_TOKENS.has(left);
}

export class CodexCapabilityPreflightError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'CodexCapabilityPreflightError';
    this.details = details;
  }
}

export function normalizePluginSelector(selector) {
  return String(selector || '')
    .trim()
    .toLowerCase()
    .replace(/@openai-curated-remote$/u, '@openai-curated');
}

// Generated transcripts can contain quoted prompts, timestamps that look
// like skill selectors, or commands to install plugins. Keep ordinary
// Markdown directives (including quoted skill names) outside these logs.
function* instructionLines(text) {
  let fence;
  for (const raw of String(text || '').split(/\r?\n/u)) {
    const line = raw.trim().replace(/^(?:>\s*)+/, '');
    if (fence) {
      if (line.startsWith(fence) && /^(?:`+|~+)$/.test(line)) fence = null;
      continue;
    }
    const start = /^(`{3,}|~{3,})\s*(?:logs?|console|output|transcript|jsonl)\b/i.exec(line);
    if (start) {
      fence = start[1];
      continue;
    }
    if (/^(?:\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d|\[?\d\d:\d\d:\d\d(?:\.\d+)?\]?\s+\[|\[(?:STDOUT|STDERR|INFO|WARN(?:ING)?|ERROR|DEBUG|HIVE-MIND[^\]]*)\]|\{\s*"type"\s*:)/i.test(line)) continue;
    yield line;
  }
}

export function detectRequiredCodexCapabilities(text, { source = null } = {}) {
  const plugins = new Set();
  const skills = new Set();
  // Issue #2088: a fully qualified reference — `plugin@marketplace` in plugin
  // context, or `plugin:skill` in requirement context — names a capability that
  // prose cannot produce by accident, so an unrepairable failure for one of
  // these is a real blocker. A bare `$name` or `` `name` skill `` token is a
  // guess about free text and stays advisory, which keeps issue #2077's
  // false-positive protection intact.
  const explicit = new Set();
  // Every accepted capability keeps the line it came from so `--verbose` can
  // explain a detection instead of only reporting its consequence (issue #2077).
  const evidence = [];
  const rejected = [];

  const accept = (target, value, line, { qualified = false } = {}) => {
    if (!isCapabilityName(value)) {
      rejected.push({ capability: value, line, source });
      return;
    }
    target.add(value);
    if (qualified) explicit.add(value);
    evidence.push({ capability: value, line, explicit: qualified, source });
  };

  for (const line of instructionLines(text)) {
    if (!line || !REQUIREMENT_WORDS.test(line) || NEGATED_REQUIREMENT.test(line)) continue;

    for (const match of line.matchAll(PLUGIN_SELECTOR)) {
      const selector = normalizePluginSelector(match[1]);
      if (hasExplicitPluginContext(line, match)) accept(plugins, selector, line, { qualified: true });
      else rejected.push({ capability: selector, line, source });
    }
    // Issue #2102: a conjunction shares one requirement verb. `invoke `a:x` and
    // `a:y`` only puts `a:x` in capability context, so a later reference to a
    // namespace already qualified on the same line inherits the qualification
    // instead of being dropped. Restricting inheritance to the same namespace,
    // and still rejecting structured-data values, keeps issues #2077 and #2080
    // from resurfacing: prose cannot produce a second `ns:name` token for a
    // namespace that was just named in an explicit requirement.
    const lineSkills = [...line.matchAll(NAMESPACED_SKILL)].map(match => ({ skill: match[1].toLowerCase(), qualified: hasExplicitCapabilityContext(line, match) }));
    const qualifiedNamespaces = new Set(lineSkills.filter(entry => entry.qualified).map(entry => skillParts(entry.skill).namespace));
    for (const entry of lineSkills) {
      const { namespace, name } = skillParts(entry.skill);
      const inherited = qualifiedNamespaces.has(namespace) && !STRUCTURED_DATA_VALUES.has(name);
      if (entry.qualified || inherited) accept(skills, entry.skill, line, { qualified: true });
      else rejected.push({ capability: entry.skill, line, source });
    }
    for (const match of line.matchAll(EXPLICIT_BARE_SKILL)) accept(skills, (match[1] || match[2]).toLowerCase(), line);
  }

  return { plugins: [...plugins].sort(), skills: [...skills].sort(), explicit: [...explicit].sort(), evidence, rejected };
}

export const isExplicitRequirement = (requirements, capability) => (requirements?.explicit || []).includes(String(capability || '').toLowerCase());

export function applyCodexCapabilityEnv(env, { codexHome, baseCodexHome, sqliteHome } = {}) {
  if (!codexHome) return env;
  const taskEnv = { ...env, CODEX_HOME: codexHome, HIVE_MIND_PARENT_CODEX_HOME: baseCodexHome };
  if (sqliteHome) taskEnv.CODEX_SQLITE_HOME = sqliteHome;
  return taskEnv;
}

const defaultRunCommand = async ({ command, args, env = process.env, cwd, signal }) => {
  if (command !== 'gh' && selectedCodexAuthHome(env)) {
    await readCanonicalCodexAuth(env.CODEX_AUTH_HOME, { configurationHome: env.CODEX_HOME, expectedIdentity: env.HIVE_MIND_CODEX_AUTH_IDENTITY });
    command = (await verifyNativeCodexCommand({ command, searchPath: env.PATH })).entrypoint;
  }
  try {
    const result = await execFileAsync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 120_000, signal });
    return { stdout: result.stdout?.toString() || '', stderr: result.stderr?.toString() || '', code: 0 };
  } catch (error) {
    return { stdout: error.stdout || '', stderr: error.stderr || error.message, code: Number.isInteger(error.code) ? error.code : 1 };
  }
};

const commandFailure = result => {
  const exit = Number.isInteger(result.code) ? result.code : 'unknown';
  const cause = /\b(permission denied|access denied|unauthorized|forbidden|timed out|rate limit exceeded|no space left on device|ECONNRESET|ETIMEDOUT|ENOENT|EACCES)\b/iu.exec(commandOutput(result));
  return cause ? `${cause[0]} (exit ${exit})` : `exit ${exit}`;
};

const parseJsonCommand = (result, label, validate) => {
  if (result.code !== 0) throw new CodexCapabilityPreflightError(`${label} failed (${commandFailure(result)})`);
  try {
    const data = JSON.parse(result.stdout?.toString() || '');
    if (!data || typeof data !== 'object' || data.error || (validate && !validate(data))) throw new Error('Incomplete response.');
    return data;
  } catch {
    throw new CodexCapabilityPreflightError(`${label} returned invalid JSON or incomplete evidence.`);
  }
};

const catalogEntries = catalog => [...(catalog?.installed || []), ...(catalog?.available || [])];

// Issue #2084: `codex plugin list` reports enablement, not model visibility.
//
// Codex renders the skills the model can actually see into a
// `<skills_instructions>` block in the prompt. `codex debug prompt-input`
// prints that prompt, so parsing the block is the only client-side signal that
// matches what the model receives. Entries are rendered as
// `- <name>: <description> (file: <path>)`, where `<name>` is bare for skills
// under `$CODEX_HOME/skills` and `<plugin>:<skill>` for plugin-provided ones.
export const parseModelVisibleSkills = (promptInput = '') => {
  const catalog = parseModelVisibleSkillCatalog(promptInput);
  return catalog ? new Set(catalog.entries.map(entry => entry.name)) : null;
};

const unsupportedPromptProbe = result => result.code !== 0 && /(?:unrecognized|unknown) (?:command|subcommand).*prompt-input|prompt-input.*(?:unrecognized|unknown) (?:command|subcommand)/iu.test(commandOutput(result));

const catalogBoundaryError = (message, details = {}) => new CodexCapabilityPreflightError(message, { ...details, failClosed: true, securityBoundary: true });

// Only a CLI that explicitly reports `debug prompt-input` as unsupported keeps
// the legacy advisory behavior. Any other probe failure or unparsable success
// leaves a security/control decision uncertain and therefore fails closed.
const readModelVisibleSkills = async ({ command, env, runCommand, log }) => {
  const result = await runCommand({ command, args: ['debug', 'prompt-input', promptText('prompt.templates.connection.codexProbe', {}, { locale: 'en' })], env });
  if (result.code !== 0) {
    if (!unsupportedPromptProbe(result)) throw catalogBoundaryError(`Could not verify the model-visible Codex skill catalog: prompt probe failed (${commandFailure(result)}).`);
    await log(`   ⚠️  This Codex CLI does not support the model-visible skill catalog probe.`, { verbose: true });
    return null;
  }
  const catalog = parseModelVisibleSkillCatalog(result.stdout);
  if (!catalog) throw catalogBoundaryError('Codex prompt-input succeeded but did not contain a parseable <skills_instructions> block. The model-visible skill catalog is unknown.');
  return catalog;
};

const logModelVisibleSkills = async ({ catalog, validation, log }) => {
  await log(
    `   🔎 Model-visible skills (${catalog.entries.length}): ${
      catalog.entries
        .map(entry => entry.name)
        .sort()
        .join(', ') || 'none'
    }`,
    { verbose: true }
  );
  // Issue #4057: the trusted roots are what decides admission, so printing
  // them makes a refusal diagnosable from the log alone.
  await log(`   🧭 Trusted skill roots: ${validation.trustedRoots?.join(', ') || 'none'}`, { verbose: true });
  for (const entry of validation.allowed) await log(`   ✅ Allowed skill ${entry.name} (provider=${entry.providerId}, version=${entry.version}, path=${entry.path})`, { verbose: true });
  for (const entry of validation.rejected || []) await log(`   ⛔ Refused skill ${entry.name} (origin=${entry.origin}, path=${entry.canonical}${entry.path && entry.path !== entry.canonical ? `, rendered=${entry.path}` : ''})`, { verbose: true });
};

const checkModelVisibleSkills = async ({ command, env, runCommand, log, requiredSkills = [], codexHome, projectDir, plugins = [] }) => {
  let catalog = await readModelVisibleSkills({ command, env, runCommand, log });
  if (!catalog) return { status: 'unknown', visible: null, missing: [], skillCatalog: [], fingerprint: null };
  // Stock releases can ship system skills outside the bundled native manifest.
  const allowSystemSkills = !isStockCodexAllowed(env) || isCodexSystemSkillsEnabled(env);
  const validate = () => validateModelVisibleSkillCatalog({ catalog, codexHome, projectDir, selectedPlugins: plugins, requiredSkills, allowSystemSkills });
  let validation = await validate();
  await logModelVisibleSkills({ catalog, validation, log });
  // Issue #4057: a skill outside the allowlist, typically one the host
  // installed under `$HOME/.agents/skills`, is switched off in the per-task
  // CODEX_HOME and the catalog is probed again. Repository skills keep working
  // and host instructions still never reach the model; whatever survives the
  // second probe fails closed below.
  if (validation.violations.length > 0 && codexHome) {
    const disabled = await disableScopedCodexSkills({ codexHome, skills: validation.rejected });
    if (disabled.length > 0) {
      await log(`   🚫 Disabled ${disabled.length} skill(s) outside the task allowlist for this task only: ${disabled.map(entry => `${entry.name} (${entry.origin})`).join(', ')}`);
      for (const entry of disabled) await log(`      ${entry.name}: ${entry.canonical}`, { verbose: true });
      catalog = await readModelVisibleSkills({ command, env, runCommand, log });
      if (!catalog) throw catalogBoundaryError('The Codex skill catalog probe stopped working after out-of-allowlist skills were disabled.');
      validation = await validate();
      await logModelVisibleSkills({ catalog, validation, log });
    }
  }
  const visible = new Set(validation.allowed.map(entry => entry.name));
  if (validation.violations.length > 0) {
    throw catalogBoundaryError(`Codex exposed skill instructions outside the capability allowlist: ${validation.violations.join(' ')}`, {
      unexpected: validation.violations,
      visible: catalog.entries,
    });
  }
  return { status: validation.missing.length === 0 ? 'satisfied' : 'missing', visible, missing: validation.missing, skillCatalog: validation.allowed, fingerprint: validation.fingerprint };
};

const skillVisibilityError = ({ missing, visible, requirements, repairs = [] }) => new CodexCapabilityPreflightError(`Codex reports the required plugins as installed, but the model cannot see: ${missing.join(', ')}. ` + `A plugin must survive Codex loader reconciliation and have a valid payload under ` + `CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/skills before its skills are exposed. ` + `Visible skills were: ${visible ? [...visible].sort().join(', ') || 'none' : 'unknown'}.` + (repairs.length > 0 ? ` Attempted repairs: ${repairs.join(', ')}.` : ''), { missing, failClosed: missing.some(skill => isExplicitRequirement(requirements, skill)) });

const verifyModelVisibleSkills = async options => {
  const { log, requiredSkills, requirements } = options;
  const outcome = await checkModelVisibleSkills(options);
  if (outcome.status === 'unknown') return outcome;
  if (outcome.status === 'satisfied') {
    if (requiredSkills?.length) await log(`   ✅ Verified ${requiredSkills.length} required skill(s) are visible to the model`);
    return outcome;
  }
  throw skillVisibilityError({ missing: outcome.missing, visible: outcome.visible, requirements });
};

/** Re-check the catalog immediately before an execution or retry. */
export const verifyCodexCapabilityExecutionCatalog = async ({ capabilityPreflight, projectDir, codexPath = 'codex', env, runCommand = defaultRunCommand, log = async () => {} }) => {
  if (!capabilityPreflight?.codexHome) return capabilityPreflight;
  const command = codexPath;
  const scopedEnv = applyCodexCapabilityEnv(env, capabilityPreflight);
  const selectedAuth = selectedCodexAuthHome(scopedEnv);
  if (selectedAuth) await readCanonicalCodexAuth(selectedAuth, { configurationHome: capabilityPreflight.codexHome, expectedIdentity: scopedEnv.HIVE_MIND_CODEX_AUTH_IDENTITY });
  if (capabilityPreflight.sharedAuth) await linkCodexTaskAuth(capabilityPreflight.codexHome, capabilityPreflight.sharedAuth, { verifyOnly: true });
  const runCodexCommand = invocation => runCommand({ ...invocation, cwd: projectDir });
  const visibility = await checkModelVisibleSkills({
    command,
    env: scopedEnv,
    runCommand: runCodexCommand,
    log,
    requiredSkills: capabilityPreflight.skills,
    codexHome: capabilityPreflight.codexHome,
    projectDir,
    plugins: capabilityPreflight.plugins,
  });
  if (visibility.status === 'missing') throw catalogBoundaryError(`The final Codex execution catalog is missing required skills: ${visibility.missing.join(', ')}.`);
  if (capabilityPreflight.skillCatalogFingerprint && visibility.fingerprint !== capabilityPreflight.skillCatalogFingerprint) {
    throw catalogBoundaryError(`The model-visible Codex skill catalog changed after preflight (expected ${capabilityPreflight.skillCatalogFingerprint}, received ${visibility.fingerprint || 'an unverifiable catalog'}).`);
  }
  return { ...capabilityPreflight, skillCatalog: visibility.skillCatalog, skillCatalogFingerprint: visibility.fingerprint };
};

const pluginProvidesSkill = async (plugin, skill) => {
  const sourcePath = plugin?.source?.path;
  if (!sourcePath) return false;
  const { name } = skillParts(skill);
  try {
    await fs.access(path.join(sourcePath, 'skills', name, 'SKILL.md'));
    return true;
  } catch {
    return false;
  }
};

// Codex names a repository skill by its SKILL.md front matter, not by its
// directory (issue #3785), so a bounded walk checks both spellings.
const SKILL_WALK_LIMIT = 500;
const skillFrontMatterName = text => /^---\r?\n[\s\S]*?^name:\s*["']?([^"'\r\n]+?)["']?\s*$/mu.exec(text)?.[1]?.toLowerCase() || null;
const skillExistsInDirectories = async (skill, skillDirectories) => {
  const { name } = skillParts(skill);
  for (const directory of skillDirectories || []) {
    const pending = [directory];
    for (let visited = 0; pending.length > 0 && visited < SKILL_WALK_LIMIT; visited += 1) {
      const current = pending.shift();
      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const target = path.join(current, entry.name);
        if (entry.isDirectory()) pending.push(target);
        else if (entry.name === 'SKILL.md') {
          if (path.basename(current).toLowerCase() === name) return true;
          const text = await fs.readFile(target, 'utf8').catch(() => '');
          if (skillFrontMatterName(text) === name) return true;
        }
      }
    }
  }
  return false;
};

// Issue #2088: repairing a payload requires knowing *which* plugin is expected
// to provide each required skill, so resolution reports the mapping rather than
// only the set of plugin selectors.
export async function resolveRequiredCapabilities({ requirements, catalog, skillDirectories = [] }) {
  const entries = catalogEntries(catalog);
  const byId = new Map(entries.map(entry => [normalizePluginSelector(entry.pluginId), entry]));
  const selected = new Map();
  const providers = new Map();
  const missing = [];

  for (const selector of requirements.plugins || []) {
    const normalized = normalizePluginSelector(selector);
    const entry = byId.get(normalized);
    if (!entry) missing.push(normalized);
    else selected.set(normalized, entry);
  }

  for (const skill of requirements.skills || []) {
    const { namespace } = skillParts(skill);
    if (!namespace && (await skillExistsInDirectories(skill, skillDirectories))) continue;
    let candidates = entries;
    if (namespace) candidates = entries.filter(entry => entry.name === namespace || String(entry.pluginId || '').startsWith(`${namespace}@`));

    let provider = null;
    for (const entry of candidates) {
      if (await pluginProvidesSkill(entry, skill)) {
        provider = entry;
        break;
      }
    }
    if (provider) {
      selected.set(normalizePluginSelector(provider.pluginId), provider);
      providers.set(skill, { pluginId: normalizePluginSelector(provider.pluginId), pluginName: provider.name || skillParts(skill).namespace, skillName: skillParts(skill).name });
    } else missing.push(skill);
  }

  if (missing.length > 0) {
    // A missing capability that the issue named explicitly is a blocker; one
    // inferred from prose is a guess that failed (issues #2077 and #2088).
    // Only `plugin@marketplace` selectors qualify here: at this point nothing
    // has corroborated the detection, and a `plugin:skill` token the catalog has
    // never heard of is more likely a false positive (issue #2080) than a real
    // requirement. Once the catalog *does* resolve the provider, a skill that
    // repair cannot materialize does fail closed further down.
    const explicitMissing = missing.filter(capability => isExplicitRequirement(requirements, capability) && capability.includes('@'));
    throw new CodexCapabilityPreflightError(`Required Codex capability unavailable: ${missing.join(', ')}. ` + `Run 'codex plugin list --available --json' in the operator container and configure a marketplace that provides it. ` + `Hive Mind installs discovered capabilities into repository-scoped CODEX_HOME state; it does not enable plugins globally.`, { missing, failClosed: explicitMissing.length > 0 });
  }

  return { plugins: [...selected.keys()].sort(), providers };
}

export async function resolveRequiredPlugins(options) {
  return (await resolveRequiredCapabilities(options)).plugins;
}

// Issue #2102: the requirement corpus has to include the instructions the target
// repository gives the agent. CEHR2005/GCS-TS#5 delegated its entire mandatory
// workflow to `AGENTS.md` ("Follow the repository and nested engine `AGENTS.md`
// instructions"), so an issue-only corpus detected nothing, provisioning was
// skipped, and the model was left to call `request_plugin_install` — which
// `codex exec` can never satisfy.
//
// `CLAUDE.md` is scanned for parity with `--tool claude` (see
// `lib/agents/agents-md-claude-support.mjs`, which presents `AGENTS.md` under that name)
// and `.codex/*.md` for repositories that keep Codex-specific rules there.
const AGENT_INSTRUCTION_FILENAMES = new Set([...AGENTS_MD_FILENAMES, CLAUDE_MD_FILENAME, 'claude.md']);
const CODEX_INSTRUCTION_DIRECTORY = '.codex';
// Vendored dependencies, build output and VCS internals carry instructions that
// belong to other projects; reading them would invent requirements the task
// never had.
const SKIPPED_INSTRUCTION_DIRECTORIES = new Set(['__pycache__', 'build', 'coverage', 'dist', 'node_modules', 'out', 'target', 'tmp', 'vendor', 'venv']);
const WALKED_HIDDEN_DIRECTORIES = new Set([CODEX_INSTRUCTION_DIRECTORY, '.github']);
const INSTRUCTION_WALK_LIMITS = Object.freeze({ maxDepth: 3, maxFiles: 24, maxBytes: 256 * 1024 });

const isInstructionFile = ({ name, directoryName }) => AGENT_INSTRUCTION_FILENAMES.has(name) || (directoryName === CODEX_INSTRUCTION_DIRECTORY && name.toLowerCase().endsWith('.md'));

/**
 * Bounded walk over the checked-out repository's agent instruction files.
 *
 * Bounded on purpose: depth, file count and file size are all capped. A
 * candidate dropped by the count or size cap is reported in `skipped`, so a
 * truncated scan is visible in the log instead of looking like "nothing to
 * find"; directories excluded by name or depth are not reported, because
 * listing every skipped `node_modules` would bury that signal. Symlinked
 * directories are not followed, which also makes the walk cycle-free.
 */
export async function collectAgentInstructionFiles({ projectDir, maxDepth = INSTRUCTION_WALK_LIMITS.maxDepth, maxFiles = INSTRUCTION_WALK_LIMITS.maxFiles, maxBytes = INSTRUCTION_WALK_LIMITS.maxBytes } = {}) {
  const files = [];
  const skipped = [];
  if (!projectDir) return { files, skipped };

  const candidates = [];
  const walk = async (directory, relative, depth) => {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!relative && error.code === 'ENOENT') return;
      skipped.push({ relativePath: relative || '.', reason: 'unreadable-directory' });
      return;
    }
    const directoryName = relative ? path.posix.basename(relative) : '';
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (SKIPPED_INSTRUCTION_DIRECTORIES.has(entry.name)) continue;
        if (entry.name.startsWith('.') && !WALKED_HIDDEN_DIRECTORIES.has(entry.name)) continue;
        await walk(path.join(directory, entry.name), relativePath, depth + 1);
      } else if (entry.isFile() && isInstructionFile({ name: entry.name, directoryName })) {
        candidates.push({ relativePath, absolutePath: path.join(directory, entry.name), depth });
      }
    }
  };
  await walk(projectDir, '', 0);

  candidates.sort((left, right) => left.depth - right.depth || left.relativePath.localeCompare(right.relativePath));
  for (const candidate of candidates) {
    let stats;
    try {
      stats = await fs.lstat(candidate.absolutePath);
    } catch {
      skipped.push({ relativePath: candidate.relativePath, reason: 'stat-failed' });
      continue;
    }
    if (stats.size > maxBytes) {
      skipped.push({ relativePath: candidate.relativePath, reason: 'too-large', bytes: stats.size });
      continue;
    }
    if (files.length >= maxFiles) {
      skipped.push({ relativePath: candidate.relativePath, reason: 'max-files' });
      continue;
    }
    try {
      files.push({ relativePath: candidate.relativePath, text: await readTaskConfig(candidate.absolutePath, fs, maxBytes), bytes: stats.size });
    } catch {
      skipped.push({ relativePath: candidate.relativePath, reason: 'unreadable-file' });
    }
  }
  return { files, skipped };
}

/**
 * Issue #2102 escape hatch: `--require-codex-plugin` /
 * `HIVE_MIND_CODEX_REQUIRED_PLUGINS` let an operator state a requirement that no
 * text declares. A selector without a marketplace cannot be installed by
 * `codex plugin add`, so it is reported rather than silently ignored.
 */
export function parseRequiredCapabilityOverrides(value) {
  const tokens = (Array.isArray(value) ? value : [value])
    .flatMap(entry =>
      String(entry ?? '')
        .split(/[,;\s]+/u)
        .map(token => token.trim())
    )
    .filter(Boolean);
  const plugins = new Set();
  const invalid = [];
  for (const token of tokens) {
    const selector = normalizePluginSelector(token);
    if (selector.includes('@') && isCapabilityName(selector)) plugins.add(selector);
    else invalid.push(token);
  }
  return { plugins: [...plugins].sort(), invalid };
}

/**
 * Requirement corpus for the Codex capability preflight: the issue (title, body,
 * comments), the checked-out repository's agent instruction files, and operator
 * overrides. `sources` names everything that was scanned so a zero-requirement
 * result is explainable from the log alone (issue #2102).
 */
export async function collectCodexCapabilityRequirements({ owner, repo, issueNumber, projectDir, runCommand = defaultRunCommand, env = process.env, requiredPlugins, instructionLimits } = {}) {
  const segments = [];
  const sources = [];

  if (owner && repo && issueNumber) {
    const issue = await readIssueRequirementSegments({ owner, repo, issueNumber, runCommand, env, parseJsonCommand });
    segments.push(...issue.segments);
    sources.push(...issue.sources);
  }

  const instructions = await collectAgentInstructionFiles({ projectDir, ...instructionLimits });
  for (const file of instructions.files) {
    segments.push({ source: file.relativePath, text: file.text });
    sources.push(file.relativePath);
  }

  const plugins = new Set();
  const skills = new Set();
  const explicit = new Set();
  const evidence = [];
  const rejected = [];
  for (const segment of segments) {
    const detected = detectRequiredCodexCapabilities(segment.text, { source: segment.source });
    for (const plugin of detected.plugins) plugins.add(plugin);
    for (const skill of detected.skills) skills.add(skill);
    for (const capability of detected.explicit) explicit.add(capability);
    evidence.push(...detected.evidence);
    rejected.push(...detected.rejected);
  }

  for (const { label, value } of [
    { label: '--require-codex-plugin', value: requiredPlugins },
    { label: 'HIVE_MIND_CODEX_REQUIRED_PLUGINS', value: env?.HIVE_MIND_CODEX_REQUIRED_PLUGINS },
  ]) {
    const overrides = parseRequiredCapabilityOverrides(value);
    if (overrides.plugins.length === 0 && overrides.invalid.length === 0) continue;
    sources.push(label);
    for (const selector of overrides.plugins) {
      plugins.add(selector);
      // An operator override is as explicit as a requirement gets, so it fails
      // closed like any other declared capability (issue #2088).
      explicit.add(selector);
      evidence.push({ capability: selector, line: `${label}=${selector}`, explicit: true, source: label });
    }
    for (const token of overrides.invalid) rejected.push({ capability: token, line: `${label}=${token} (expected plugin@marketplace)`, source: label });
  }

  // Issue #3785: plugins the repository enables in its own `.codex/config.toml`
  // are provisioned into this task's private scope. They are declarations, not
  // issue instructions, so a marketplace miss degrades instead of failing.
  const repositoryConfig = await readRepositoryCodexConfig({ projectDir });
  if (repositoryConfig.plugins.length > 0) sources.push(REPOSITORY_CODEX_CONFIG);
  for (const selector of repositoryConfig.plugins) {
    plugins.add(selector);
    evidence.push({ capability: selector, line: `[plugins."${selector}"] enabled = true`, explicit: false, source: REPOSITORY_CODEX_CONFIG });
  }

  return { plugins: [...plugins].sort(), skills: [...skills].sort(), explicit: [...explicit].sort(), evidence, rejected, sources, skippedInstructionFiles: instructions.skipped, repositoryConfig };
}

const syncFileIfPresent = async (source, target) => {
  try {
    await fs.copyFile(source, target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      await fs.rm(target, { force: true });
      return false;
    }
    throw error;
  }
};

const readIfPresent = async (filePath, scoped = false) => {
  try {
    return scoped ? await readTaskConfig(filePath) : await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
};

const escapeRegExp = value => String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

// A line inside a multi-line string is data, not structure: `[plugins."x"]`
// written inside `"""…"""` is a string, and treating it as a table header would
// splice a key into the operator's value.
const markStructuralLines = lines => {
  const structural = [];
  let openDelimiter = null;
  for (const line of lines) {
    structural.push(openDelimiter === null);
    let rest = line;
    for (;;) {
      if (openDelimiter) {
        const closeIndex = rest.indexOf(openDelimiter);
        if (closeIndex === -1) break;
        rest = rest.slice(closeIndex + openDelimiter.length);
        openDelimiter = null;
        continue;
      }
      const opened = /"""|'''/u.exec(rest);
      if (!opened) break;
      openDelimiter = opened[0];
      rest = rest.slice(opened.index + opened[0].length);
    }
  }
  return structural;
};

// TOML accepts the same setting as a header table, a dotted key, or an inline
// table. Appending `[features]` next to any of the other two is a duplicate-key
// document that Codex refuses to load, which would break every scoped
// invocation for the repository — so each spelling is edited in place.
export const setTomlTableBoolean = ({ config, table, key, value }) => {
  const lines = String(config || '')
    .replace(/\r\n/gu, '\n')
    .split('\n');
  const structural = markStructuralLines(lines);
  const [escapedTable, escapedKey] = [escapeRegExp(table), escapeRegExp(key)];
  const quoted = name => `(?:${name}|"${name}"|'${name}')`;
  const tableHeaderPattern = new RegExp(`^\\s*\\[\\s*${quoted(escapedTable)}\\s*\\]\\s*(?:#.*)?$`, 'u');
  const anyTableHeaderPattern = /^\s*\[\[?[^\]]*\]\]?\s*(?:#.*)?$/u;
  // The value is everything before an optional trailing comment, so a comment
  // an operator attached to the setting survives the rewrite.
  const assignmentPattern = name => new RegExp(`^(\\s*${name}\\s*=\\s*)([^#]*?)(\\s*(?:#.*)?)$`, 'u');
  const keyPattern = assignmentPattern(quoted(escapedKey));
  const dottedPattern = assignmentPattern(`${quoted(escapedTable)}\\s*\\.\\s*${quoted(escapedKey)}`);
  const inlineTablePattern = new RegExp(`^(\\s*${quoted(escapedTable)}\\s*=\\s*\\{)([^}]*)(\\}\\s*(?:#.*)?)$`, 'u');
  const finish = () => `${lines.join('\n').trimEnd()}\n`;
  const isStructural = index => structural[index];

  const tableStart = lines.findIndex((line, index) => isStructural(index) && tableHeaderPattern.test(line));
  if (tableStart !== -1) {
    let tableEnd = lines.length;
    for (let index = tableStart + 1; index < lines.length; index++) {
      if (isStructural(index) && anyTableHeaderPattern.test(lines[index])) {
        tableEnd = index;
        break;
      }
    }
    for (let index = tableStart + 1; index < tableEnd; index++) {
      // Any existing value is replaced, not only a boolean literal: leaving a
      // stale `remote_plugin = 1` behind and appending a second assignment is
      // also a duplicate key.
      if (isStructural(index) && keyPattern.test(lines[index])) {
        lines[index] = lines[index].replace(keyPattern, `$1${value}$3`);
        return finish();
      }
    }
    // Insert after the table's last content line so the key is not separated
    // from its own table by the blank lines that precede the next one.
    let insertAt = tableEnd;
    while (insertAt > tableStart + 1 && lines[insertAt - 1].trim() === '') insertAt--;
    lines.splice(insertAt, 0, `${key} = ${value}`);
    return finish();
  }

  // Outside any table header the operator may have used a dotted key or an
  // inline table for the same setting.
  const rootEnd = lines.findIndex((line, index) => isStructural(index) && anyTableHeaderPattern.test(line));
  const rootLimit = rootEnd === -1 ? lines.length : rootEnd;
  for (let index = 0; index < rootLimit; index++) {
    if (!isStructural(index)) continue;
    if (dottedPattern.test(lines[index])) {
      lines[index] = lines[index].replace(dottedPattern, `$1${value}$3`);
      return finish();
    }
    const inlineTable = inlineTablePattern.exec(lines[index]);
    if (inlineTable) {
      const [, prefix, contents, suffix] = inlineTable;
      // The trailing separator is captured so the operator's spacing inside the
      // braces survives the rewrite.
      const inlineKeyPattern = new RegExp(`(^|,)(\\s*${quoted(escapedKey)}\\s*=\\s*)[^,]*?(\\s*)(,|$)`, 'u');
      const nextContents = inlineKeyPattern.test(contents) ? contents.replace(inlineKeyPattern, `$1$2${value}$3$4`) : `${contents.trim() ? `${contents.trimEnd()}, ` : ' '}${key} = ${value} `;
      lines[index] = `${prefix}${nextContents}${suffix}`;
      return finish();
    }
  }

  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  if (lines.length > 0) lines.push('');
  lines.push(`[${table}]`, `${key} = ${value}`, '');
  return lines.join('\n');
};

// Remote/account-synced plugin state can rehydrate an unrequested cache after a
// local cleanup. Every repository scope therefore disables remote plugin sync;
// explicitly selected providers are materialized from the inspected local
// catalog instead (issues #2094 and #2254).
// Issue #3785: the operator baseline pins `features.plugins = false`, because
// with plugins enabled and the remote catalog off Codex clones the curated
// marketplace on every start. Only a scope that must discover or load selected
// plugins re-enables the loader, and only inside its private CODEX_HOME.
const configureScopedPluginLoader = async ({ codexHome, plugins, discovery = false, log }) => {
  const configPath = path.join(codexHome, 'config.toml');
  const config = await readIfPresent(configPath, true);
  const pluginsEnabled = discovery || plugins.length > 0;
  let nextConfig = setTomlTableBoolean({ config, table: 'features', key: 'remote_plugin', value: false });
  nextConfig = setTomlTableBoolean({ config: nextConfig, table: 'features', key: 'plugins', value: pluginsEnabled });
  // Hosted ChatGPT connectors stay off unless selected plugins may bundle them.
  const appsEnabled = plugins.length > 0;
  nextConfig = setTomlTableBoolean({ config: nextConfig, table: 'features', key: 'apps', value: appsEnabled });
  if (nextConfig !== config) await writeTaskConfig(configPath, nextConfig);
  await log(`   🧭 Scoped Codex loader: remote_plugin=false, plugins=${pluginsEnabled}, apps=${appsEnabled}; selected providers: ${plugins.join(', ') || 'none'}`, { verbose: true });
};

const scopedConfig = (baseConfig, env) => {
  let config;
  try {
    config = parseToml(baseConfig || '', { integersAsBigInt: 'asNeeded' });
  } catch {
    // TOML diagnostics can quote private values. Never pass them to task logs
    // or degrade malformed input into a scope that reaches native discovery.
    throw catalogBoundaryError('Cannot establish task configuration from malformed operator Codex configuration.');
  }
  // Quoted keys, dotted assignments, inline and nested tables all represent
  // the same plugin authority. Headers embedded in strings are ordinary data.
  const policy = agentLimit(config, env);
  for (const key of ['plugins', 'marketplaces', 'mcp_servers', 'skills', 'projects', 'profile', 'profiles', 'sqlite_home', 'log_dir', 'hooks', 'agents', 'notify', ...CODEX_GLOBAL_INSTRUCTION_KEYS]) delete config[key];
  // A numeric ceiling is safe to project. Custom agent roles stay excluded.
  if (env || policy.source === 'operator') applyAgentLimit(config, policy);
  config.cli_auth_credentials_store = 'file';
  config.features = { ...config.features, daemon_auto_start: false, remote_plugin: false, plugins: false, apps: false };
  for (const feature of CODEX_MEMORY_DISABLE_FEATURES) config.features[feature] = false;
  return { text: stringifyToml(config), policy };
};

// Defer defaults until worker preflight so its report can distinguish a
// projected operator override from an absent setting.
export const sanitizeCodexOperatorConfig = baseConfig => scopedConfig(baseConfig).text;

// Runtime settings follow the operator config, but plugin declarations never
// do: each task rebuilds its exact selected provider set from an empty scope.
const syncScopedConfig = async ({ baseConfigPath, scopedConfigPath, env }) => {
  const baseConfig = await readIfPresent(baseConfigPath);
  const { text, policy } = scopedConfig(baseConfig, env);
  await writeTaskConfig(scopedConfigPath, text);
  return policy;
};

const prepareScopedCodexHome = async ({ baseCodexHome, codexHome, sqliteHome, env, log = async () => {} }) => {
  const selectedAuth = selectedCodexAuthHome(env);
  if (selectedAuth) await readCanonicalCodexAuth(selectedAuth, { configurationHome: baseCodexHome, expectedIdentity: env.HIVE_MIND_CODEX_AUTH_IDENTITY });
  await fs.mkdir(codexHome, { recursive: true });
  // These directories can contribute instructions independently of current
  // installation metadata. Remove them before copying any runtime state.
  await Promise.all([fs.rm(path.join(codexHome, 'plugins'), { recursive: true, force: true }), fs.rm(path.join(codexHome, 'skills'), { recursive: true, force: true }), fs.rm(path.join(codexHome, '.tmp', 'plugins'), { recursive: true, force: true }), fs.rm(path.join(codexHome, '.tmp', 'plugins.sha'), { force: true }), fs.rm(path.join(codexHome, '.tmp', 'plugins.sync.lock'), { force: true })]);
  const limit = await syncScopedConfig({ env, baseConfigPath: path.join(baseCodexHome, 'config.toml'), scopedConfigPath: path.join(codexHome, 'config.toml') });
  // Docker, Router and the image wrapper mount these roots from HOME, so a
  // relocated CODEX_HOME must not move them (issue #4248).
  const { auth, audit } = codexStatePaths(env.HOME || path.dirname(baseCodexHome));
  if (!selectedAuth && !isRoutedCodex(env)) {
    if (!env.HIVE_MIND_PARENT_SESSION_ID) await prepareCodexOperatorAuth(baseCodexHome, auth);
    await linkCodexTaskAuth(codexHome, auth);
  }
  await linkCodexTaskAudit(codexHome, env.HIVE_MIND_CODEX_TASK_AUDIT_DIR || audit);
  await syncFileIfPresent(path.join(baseCodexHome, 'installation_id'), path.join(codexHome, 'installation_id'));
  // Issue #2888: rollouts go to the operator's (mounted) sessions directory, so
  // a recovery run in another container can still resume this thread.
  const sessionsOutcome = await shareScopedCodexSessions({ baseCodexHome, codexHome });
  if (sessionsOutcome.status === 'failed') throw catalogBoundaryError('Cannot establish shared Codex sessions; task execution was refused to preserve recoverable history.');
  const sessionsShare = describeScopedCodexSessions(sessionsOutcome);
  if (sessionsShare) await log(sessionsShare, { verbose: !sessionsShare.includes('⚠️') });
  return { agentLimit: limit, sqliteHome, sharedAuth: !selectedAuth && !isRoutedCodex(env) ? auth : undefined };
};

// --- issue #2088: repair the repository-scoped plugin payload ----------------
//
// `codex plugin list` reporting `installed, enabled` proves only that
// `config.toml` declares the plugin and that Codex could resolve a source for
// it. The skill loader reads
// `CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/skills`, so a
// scoped home whose cache is missing or stale exposes zero skills while every
// enablement check passes. Reproduced end to end with a real Codex CLI in
// experiments/issue-2088/reproduce-cache-repair.sh.

export const buildPluginCachePath = ({ codexHome, pluginId }) => buildAgentPluginCachePath({ agentHome: codexHome, pluginId: normalizePluginSelector(pluginId) });

export const readMaterializedPluginSkills = ({ codexHome, pluginId }) => readAgentMaterializedPluginSkills({ agentHome: codexHome, pluginId: normalizePluginSelector(pluginId) });

// `codex plugin remove` also drops the `[plugins."…"]` block, so a payload
// restored by copying it back in has to be re-declared to stay enabled.
const enablePluginInScopedConfig = async ({ agentHome: codexHome, pluginId }) => {
  const configPath = path.join(codexHome, 'config.toml');
  const config = await readIfPresent(configPath, true);
  if (new RegExp(`^\\[plugins\\."${pluginId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}"\\]`, 'mu').test(config)) return;
  await writeTaskConfig(configPath, `${config.trimEnd()}\n\n[plugins."${pluginId}"]\nenabled = true\n`);
};

const PLUGIN_PAYLOAD_REPAIRS = buildPluginPayloadRepairs({
  cli: CODEX_PLUGIN_CLI,
  onInstalled: ({ result, pluginId }) => parseJsonCommand(result, `Installing required Codex plugin ${pluginId}`),
  onCopied: enablePluginInScopedConfig,
});
// A host/global plugin cache is not an approved instruction source. Codex may
// install or reinstall from the selected marketplace, but never copy the
// operator payload into the task scope (issue #2254).
const SCOPED_PLUGIN_PAYLOAD_REPAIRS = PLUGIN_PAYLOAD_REPAIRS.slice(0, 2);

// The provider map answers "which plugin must expose which skill", which is
// what turns a payload listing into a health verdict.
const expectedSkillsByPlugin = providers => {
  const expected = new Map();
  for (const provider of providers?.values() || []) {
    const skill = `${pluginIdParts(provider.pluginId).name}:${provider.skillName}`.toLowerCase();
    expected.set(provider.pluginId, [...(expected.get(provider.pluginId) || []), skill]);
  }
  return expected;
};

export const repairScopedPluginPayloads = ({ command, env, runCommand, log, codexHome, plugins, providers, strategies = SCOPED_PLUGIN_PAYLOAD_REPAIRS, force = false }) => repairPluginPayloads({ command, env, runCommand, log, agentHome: codexHome, plugins, expectedSkills: expectedSkillsByPlugin(providers), strategies, force, label: 'repository-scoped Codex' });

export const isCodexCapabilityStrict = (env = process.env) => /^(?:1|true|yes|on)$/iu.test(String(env.HIVE_MIND_CODEX_CAPABILITY_STRICT || ''));

// Issue #2088: explicitly declared capabilities fail closed. This escape hatch
// permits a missing declared capability to degrade into an empty verified
// scope; issue #2254 catalog/provenance failures remain non-bypassable.
export const isCodexCapabilityAdvisory = (env = process.env) => /^(?:1|true|yes|on)$/iu.test(String(env.HIVE_MIND_CODEX_CAPABILITY_ADVISORY || ''));

const provisionSafeCatalogFallback = async ({ options, error, createScope }) => {
  const { owner, repo, projectDir, env = process.env, baseCodexHome = env.HIVE_MIND_PARENT_CODEX_HOME || env.CODEX_HOME || path.join(os.homedir(), '.codex'), codexPath = 'codex', runCommand = defaultRunCommand, log = async () => {} } = options;
  if (!owner || !repo) throw catalogBoundaryError('Cannot establish a repository-scoped Codex fallback after capability provisioning failed.');
  const command = codexPath;
  const { codexHome, sqliteHome } = await createScope({ baseCodexHome, owner, repo });
  const runCodexCommand = invocation => runCommand({ ...invocation, cwd: projectDir });
  const storage = await prepareScopedCodexHome({ baseCodexHome, codexHome, sqliteHome, env, log });
  await applyRepositoryCodexConfig({ codexHome, projectDir, env, defaultPlaywright: true, log });
  await configureScopedPluginLoader({ codexHome, plugins: [], log });
  const scopedEnv = applyCodexCapabilityEnv(env, { codexHome, baseCodexHome, ...storage });
  const visibility = await checkModelVisibleSkills({ command, env: scopedEnv, runCommand: runCodexCommand, log, codexHome, projectDir, plugins: [], requiredSkills: [] });
  return { required: false, degraded: true, error: error.message, plugins: [], skills: [], codexHome, baseCodexHome, ...storage, skillCatalog: visibility.skillCatalog, skillCatalogFingerprint: visibility.fingerprint };
};

export async function runCodexCapabilityPreflight(options = {}) {
  const env = options.env ?? process.env;
  const selectedAuth = selectedCodexAuthHome(env);
  if (selectedAuth) {
    const base = options.baseCodexHome ?? env.HIVE_MIND_PARENT_CODEX_HOME ?? env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
    await readCanonicalCodexAuth(selectedAuth, { configurationHome: base, expectedIdentity: env.HIVE_MIND_CODEX_AUTH_IDENTITY });
    if (!options.runCommand || options.runCommand === defaultRunCommand) {
      const command = options.codexPath ?? 'codex';
      await verifyNativeCodexCommand({ command, searchPath: env.PATH });
    }
  }
  const executionHome = env.HIVE_MIND_PARENT_SESSION_ID && env.HIVE_MIND_CODEX_TASK_AUDIT_DIR ? dockerCodexExecutionHome(os.homedir()) : undefined;
  const allocator = createCodexStorageScope(createCodexTaskScopeAllocator({ executionHome }), env);
  try {
    const result = await runScopedCapabilityPreflight(options, allocator);
    return { ...result, dispose: allocator.dispose };
  } catch (error) {
    await allocator.dispose();
    throw error;
  }
}

async function runScopedCapabilityPreflight(options, { createScope, dispose }) {
  const { log = async () => {}, env = process.env } = options;
  try {
    return await provisionCodexCapabilities({ ...options, createScope });
  } catch (error) {
    if (!(error instanceof CodexCapabilityPreflightError)) throw error;
    if (error.details?.securityBoundary) {
      await log(`❌ Codex skill catalog boundary failed: ${error.message}`);
      await log('   Codex was not started because the model-visible instruction provenance could not be verified.');
      throw error;
    }
    // Issue #2077: requirements are inferred from free-form issue prose, so a
    // preflight miss is a guess that failed rather than proof the task cannot
    // run. Aborting here discarded an otherwise healthy run because an aspect
    // ratio (`16:9`) was read as a skill name. Degrade to a warning and let
    // Codex execute with the operator's own capabilities.
    if (isCodexCapabilityStrict(env)) throw error;
    // Issue #2088: that reasoning does not extend to a capability the issue
    // named explicitly and that repair could not materialize. Continuing there
    // spends a full solver run that is already known to be unable to satisfy
    // the task, so an explicit requirement fails closed before `codex exec`.
    if (error.details?.failClosed && !isCodexCapabilityAdvisory(env)) {
      await log(`❌ Codex capability preflight failed: ${error.message}`);
      await log('   The issue names this capability explicitly, so Codex was not started. Set HIVE_MIND_CODEX_CAPABILITY_ADVISORY=1 to run degraded instead.');
      throw error;
    }
    await log(`⚠️  Codex capability preflight skipped: ${error.message}`);
    await log('   Continuing with an empty, provenance-checked repository scope. Set HIVE_MIND_CODEX_CAPABILITY_STRICT=1 to fail instead.');
    await dispose();
    return provisionSafeCatalogFallback({ options, error, createScope });
  }
}

async function provisionCodexCapabilities({ owner, repo, issueNumber, projectDir, requiredPlugins, createScope, env = process.env, baseCodexHome = env.HIVE_MIND_PARENT_CODEX_HOME || env.CODEX_HOME || path.join(os.homedir(), '.codex'), codexPath = 'codex', runCommand = defaultRunCommand, log = async () => {} } = {}) {
  // Issue #2102: requirements no longer come from the issue alone, so a missing
  // issue number (a pull-request continuation, for example) must not skip the
  // repository's own AGENTS.md/CLAUDE.md files or an operator override. Owner and
  // repo are still required: the scoped CODEX_HOME is keyed on them.
  if (!owner || !repo) throw catalogBoundaryError('Cannot establish a repository-scoped Codex skill catalog without both repository owner and name.');

  // `executeToolWithBun` uses a shell expression for execution. Preflight uses
  // execFile and therefore selects the installed Codex binary directly.
  const command = codexPath;
  const requirements = await collectCodexCapabilityRequirements({ owner, repo, issueNumber, projectDir, runCommand, env, requiredPlugins });
  const scanned = `sources: ${requirements.sources.join(', ') || 'none'}`;
  for (const { capability, source } of requirements.rejected || []) {
    await log(`   ⏭️  Ignored non-capability token '${capability}' from ${source || 'requirement text'}`, { verbose: true });
  }
  for (const { relativePath, reason, bytes } of requirements.skippedInstructionFiles || []) {
    await log(`   ⏭️  Skipped instruction file ${relativePath} (${reason}${reason === 'too-large' ? `: ${bytes} bytes` : ''})`, { verbose: true });
  }
  const hasRequirements = requirements.plugins.length > 0 || requirements.skills.length > 0;
  await log(hasRequirements ? `🔌 Codex capability preflight: detected ${requirements.plugins.length} plugin and ${requirements.skills.length} skill requirement(s) (${scanned})` : `🔌 Codex capability preflight: no plugin or skill requirements detected; verifying the empty plugin contract (${scanned})`, { verbose: !hasRequirements });
  for (const { capability, source } of requirements.evidence || []) {
    await log(`   🔎 '${capability}' detected from ${source || 'requirement text'}`, { verbose: true });
  }
  // Every Codex-side preflight operation runs from the checkout that the
  // solver will enter. Besides matching `codex exec`, this keeps any future
  // repository-local discovery deterministic without relying on Hive's launch
  // directory (issue #2094).
  const runCodexCommand = invocation => runCommand({ ...invocation, cwd: projectDir });
  // Catalog discovery writes marketplace snapshots. Run it in the same private
  // scope as installation, never in the operator home or through a writable
  // link to its marketplace (issue #3785).
  const { codexHome, sqliteHome } = await createScope({ baseCodexHome, owner, repo });
  const storage = await prepareScopedCodexHome({ baseCodexHome, codexHome, sqliteHome, env, log });
  await applyRepositoryCodexConfig({ codexHome, projectDir, env, requiredSkills: requirements.skills, repositoryConfig: requirements.repositoryConfig, defaultPlaywright: true, log });
  await configureScopedPluginLoader({ codexHome, plugins: [], discovery: hasRequirements, log });
  const scopedEnv = applyCodexCapabilityEnv(env, { codexHome, baseCodexHome, ...storage });
  let plugins = [];
  let providers = new Map();
  if (hasRequirements) {
    const catalogResult = await runCodexCommand({ command, args: ['plugin', 'list', '--available', '--json'], env: scopedEnv });
    const catalog = parseJsonCommand(catalogResult, 'Codex plugin catalog discovery');
    // Host-global Agent Skills are instructions outside the repository contract.
    const skillDirectories = projectDir ? REPOSITORY_SKILL_DIRECTORIES.map(relative => path.join(projectDir, relative)) : [];
    ({ plugins, providers } = await resolveRequiredCapabilities({ requirements, catalog, skillDirectories }));
  }
  for (const plugin of plugins) {
    await log(`   ✅ Verified ${plugin} in the Codex plugin catalog`, { verbose: true });
  }

  await configureScopedPluginLoader({ codexHome, plugins, log });

  if (plugins.length === 0) {
    if (requirements.skills.length > 0) await log('   ✅ Required Agent Skills are available from the repository skill directory');
    const visibility = await verifyModelVisibleSkills({ command, env: scopedEnv, runCommand: runCodexCommand, log, requiredSkills: requirements.skills, requirements, codexHome, projectDir, plugins });
    await log(`   Codex capability state: ${codexHome}`, { verbose: true });
    return {
      required: hasRequirements,
      plugins,
      skills: requirements.skills,
      codexHome,
      baseCodexHome,
      ...storage,
      sources: requirements.sources,
      skillCatalog: visibility.skillCatalog,
      skillCatalogFingerprint: visibility.fingerprint,
    };
  }

  // Issue #2088: install *and repair*. Enablement recorded in the scoped
  // `config.toml` survives a container restart while the payload under
  // `plugins/cache` may not, and `codex plugin list` cannot tell those states
  // apart — so the payload itself is the thing that gets checked and rebuilt.
  const repair = await repairScopedPluginPayloads({ command, env: scopedEnv, runCommand: runCodexCommand, log, codexHome, plugins, providers });
  for (const entry of repair.report) {
    if (entry.healthy) await log(`   ✅ Provisioned ${entry.pluginId} in repository-scoped Codex state`);
  }

  const verifyResult = await runCodexCommand({ command, args: ['plugin', 'list', '--json'], env: scopedEnv });
  const verifiedCatalog = parseJsonCommand(verifyResult, 'Codex capability verification');
  const verified = new Set((verifiedCatalog.installed || []).filter(plugin => plugin.installed && plugin.enabled).map(plugin => normalizePluginSelector(plugin.pluginId)));
  const unverified = plugins.filter(plugin => !verified.has(plugin));
  if (unverified.length > 0) {
    const blockedSkills = repair.unhealthy.flatMap(entry => entry.missing);
    throw new CodexCapabilityPreflightError(`Codex capability installation did not verify successfully: ${unverified.join(', ')}. ` + (blockedSkills.length > 0 ? `The required skills ${blockedSkills.join(', ')} are therefore unavailable. ` : '') + `Expected the plugin payload under CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/skills in ${codexHome}. ` + `Attempted repairs: ${repair.applied.join(', ') || 'none'}.`, {
      missing: unverified,
      failClosed: unverified.some(plugin => isExplicitRequirement(requirements, plugin)) || blockedSkills.some(skill => isExplicitRequirement(requirements, skill)),
    });
  }

  // Issue #2084: enablement is not exposure. The failing run reached this point
  // with `superpowers@openai-curated` reported as "installed, enabled" while
  // the model saw zero `superpowers:*` skills, so the run proceeded and then
  // stalled on the repository's mandatory preflight. Confirm the requirement
  // against the catalog the model actually receives.
  let visibility = await checkModelVisibleSkills({ command, env: scopedEnv, runCommand: runCodexCommand, log, requiredSkills: requirements.skills, codexHome, projectDir, plugins });
  if (visibility.status === 'missing') {
    // The payload looks materialized but the prompt disagrees: rebuild it from
    // scratch and re-probe before deciding (issue #2088).
    await log(`   🛠️  Model cannot see ${visibility.missing.join(', ')}; forcing a repository-scoped plugin payload rebuild`);
    const forced = await repairScopedPluginPayloads({ command, env: scopedEnv, runCommand: runCodexCommand, log, codexHome, plugins, providers, strategies: SCOPED_PLUGIN_PAYLOAD_REPAIRS.slice(1), force: true });
    repair.applied.push(...forced.applied);
    visibility = await checkModelVisibleSkills({ command, env: scopedEnv, runCommand: runCodexCommand, log, requiredSkills: requirements.skills, codexHome, projectDir, plugins });
  }
  if (visibility.status === 'missing') throw skillVisibilityError({ missing: visibility.missing, visible: visibility.visible, requirements, repairs: repair.applied });
  if (visibility.status === 'unknown' && repair.unhealthy.length > 0) {
    // Without the probe the materialized payload is the only evidence there is.
    const missing = repair.unhealthy.flatMap(entry => (entry.missing.length > 0 ? entry.missing : [entry.pluginId]));
    throw new CodexCapabilityPreflightError(`Repository-scoped Codex plugin payload could not be materialized for: ${missing.join(', ')}. ` + `Expected skills under CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>/skills in ${codexHome}. ` + `Attempted repairs: ${repair.applied.join(', ') || 'none'}.`, { missing, failClosed: missing.some(capability => isExplicitRequirement(requirements, capability)) });
  }
  if (visibility.status === 'satisfied' && requirements.skills.length > 0) await log(`   ✅ Verified ${requirements.skills.length} required skill(s) are visible to the model`);

  await log(`   Codex capability state: ${codexHome}`, { verbose: true });
  return { required: true, plugins, skills: requirements.skills, codexHome, baseCodexHome, ...storage, repairs: repair.applied, skillCatalog: visibility.skillCatalog, skillCatalogFingerprint: visibility.fingerprint };
}

export default {
  applyCodexCapabilityEnv,
  buildPluginCachePath,
  collectAgentInstructionFiles,
  collectCodexCapabilityRequirements,
  detectRequiredCodexCapabilities,
  isCapabilityName,
  isExplicitRequirement,
  parseRequiredCapabilityOverrides,
  readMaterializedPluginSkills,
  repairScopedPluginPayloads,
  resolveRequiredCapabilities,
  runCodexCapabilityPreflight,
  setTomlTableBoolean,
  verifyCodexCapabilityExecutionCatalog,
};
