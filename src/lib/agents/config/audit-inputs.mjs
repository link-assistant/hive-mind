/** Safety preconditions for the legacy global-config repair, issue #3785.
 * This covers its existing inputs, not every native CLI discovery surface.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { CodexStockBaselineError, validateCodexStockSkills, validatePreviousCodexStockSkills } from '../codex/stock/skills.mjs';
import { agentConfigAuditScopes, codexProfileConfigPaths, selectedXdgToolConfig } from './audit-paths.mjs';
import { auditManagedAgentConfig } from './audit-managed.mjs';
import { readAgenticCliState } from '../cli/agentic-cli-updater.mjs';
import { parseJsonWithComments } from '../../config/json-config.mjs';

const TOOL_INPUTS = {
  claude: {
    rootRelative: '.claude',
    dirs: ['.claude', '.claude/plugins', '.claude/plugins/marketplaces', '.claude/plugins/cache', '.claude/plugins/repos', '.claude/plugins/synced', '.claude/skills', '.claude/agents', '.claude/commands', '.claude/rules', '.claude/output-styles'],
    json: ['.claude.json', '.claude/.claude.json', '.claude/settings.json', '.claude/plugins/installed_plugins.json', '.claude/plugins/known_marketplaces.json'],
    opaque: ['.claude/CLAUDE.md'],
  },
  codex: {
    rootRelative: '.codex',
    dirs: ['.codex', '.codex/plugins', '.codex/plugins/cache', '.codex/plugins/marketplaces', '.codex/skills', '.codex/prompts', '.agents', '.agents/skills'],
    json: ['.codex/hooks.json'],
    text: ['.codex/config.toml'],
    opaque: ['.codex/AGENTS.md', '.codex/AGENTS.override.md', '.codex/.env'],
  },
  gemini: {
    rootRelative: '.gemini',
    dirs: ['.gemini', '.gemini/skills', '.gemini/extensions', '.gemini/commands', '.gemini/policies'],
    json: ['.gemini/settings.json'],
    opaque: ['.gemini/GEMINI.md', '.gemini/GEMINI.override.md'],
  },
  qwen: {
    rootRelative: '.qwen',
    dirs: ['.qwen', '.qwen/skills', '.qwen/extensions', '.qwen/agents'],
    json: ['.qwen/settings.json'],
    opaque: ['.qwen/QWEN.md', '.qwen/AGENTS.md'],
  },
  opencode: {
    rootRelative: '.config/opencode',
    dirs: ['.config/opencode', '.config/opencode/skills', '.config/opencode/skill', '.config/opencode/agents', '.config/opencode/agent', '.config/opencode/commands', '.config/opencode/command', '.config/opencode/plugins', '.config/opencode/plugin'],
    json: ['.config/opencode/opencode.json', '.config/opencode/opencode.jsonc', '.config/opencode/config.json'],
    opaque: ['.config/opencode/AGENTS.md'],
  },
  agent: {
    rootRelative: '.config/link-assistant-agent',
    dirs: ['.config/link-assistant-agent', '.config/link-assistant-agent/skills', '.config/link-assistant-agent/agents', '.config/link-assistant-agent/commands', '.config/link-assistant-agent/plugins'],
    json: ['.config/link-assistant-agent/config.json', '.config/link-assistant-agent/opencode.json', '.config/link-assistant-agent/opencode.jsonc'],
    opaque: ['.config/link-assistant-agent/AGENTS.md'],
  },
  antigravity: {
    rootRelative: '.gemini/antigravity-cli',
    dirs: ['.gemini/antigravity-cli', '.gemini/antigravity-cli/skills', '.gemini/antigravity-cli/plugins', '.gemini/antigravity-cli/extensions', '.agents', '.agents/skills'],
    ancestors: ['.gemini', '.gemini/config'],
    json: ['.gemini/antigravity-cli/settings.json', '.gemini/antigravity-cli/mcp_config.json', '.gemini/config/mcp_config.json'],
    opaque: ['.gemini/antigravity-cli/GEMINI.md', '.gemini/antigravity-cli/AGENTS.md'],
  },
};

const unsafe = () => new Error('Global agent configuration has unsafe, unreadable or unparseable audit inputs; no repair is permitted. Inspect configuration types, links and permissions.');
const identity = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.nlink}`;
const CONFIG_MAX_BYTES = 1024 * 1024;
const validateJsonConfig = (content, allowComments) => {
  const parsed = allowComments ? parseJsonWithComments(content) : JSON.parse(content);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw unsafe();
};

export function parseAgentConfigToml(content) {
  try {
    return parseToml(content, { integersAsBigInt: 'asNeeded' });
  } catch {
    // Parser diagnostics can contain configuration values, including secrets.
    throw unsafe();
  }
}

async function readBoundedConfig(handle) {
  // Reading through a descriptor prevents link replacement, but the inode can
  // still grow after stat. Keep both allocation and total I/O bounded.
  const buffer = Buffer.alloc(CONFIG_MAX_BYTES + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) return buffer.toString('utf8', 0, offset);
    offset += bytesRead;
  }
  throw unsafe();
}

/** Reject links, nonregular files, unreadable/malformed configuration and changed inputs.
 * Never include parser errors or input bytes in diagnostics. Directory scans
 * are bounded; config reads use O_NOFOLLOW and descriptor identity checks.
 */
export async function validateAgentConfigAuditInputs({ tool = 'all', homeDir, env = {}, systemRoots, fsImpl = fs, previous = null, readStockManifest, publishedCodexStockManifest, stockEnvironment }) {
  const io = fsImpl.promises;
  const snapshot = new Map();
  const scopes = agentConfigAuditScopes({ tool, homeDir, env });
  for (const [target, value] of (await auditManagedAgentConfig({ tool, systemRoots, fsImpl })).snapshot) snapshot.set(`managed:${target}`, value);
  let entries = 0;
  let diagnostic = '';
  let category = 'home',
    reason = 'UNSAFE_TYPE';
  const inspect = async (target, kind) => {
    reason = 'UNSAFE_TYPE';
    let info;
    try {
      info = await io.lstat(target, { bigint: true });
    } catch (error) {
      if (error.code !== 'ENOENT') {
        reason = 'UNREADABLE';
        throw unsafe();
      }
      snapshot.set(target, 'missing');
      return null;
    }
    if (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1n)) reason = 'UNSAFE_LINK';
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1n))) throw unsafe();
    if ((kind === 'dir' && !info.isDirectory()) || (kind === 'file' && !info.isFile())) throw unsafe();
    snapshot.set(target, identity(info));
    return info;
  };
  // An override may have a linked ancestor even when its final path is
  // ordinary. Track directory identity without scanning unrelated entries.
  const inspectAncestors = async target => {
    let ancestor = path.dirname(target);
    while (true) {
      const info = await io.lstat(ancestor, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') {
          reason = 'UNREADABLE';
          throw unsafe();
        }
        return null;
      });
      if (info && !info.isDirectory()) throw unsafe();
      snapshot.set(`ancestor:${ancestor}`, info ? `${info.dev}:${info.ino}` : 'missing');
      if (ancestor === path.dirname(ancestor)) break;
      ancestor = path.dirname(ancestor);
    }
  };
  try {
    // A linked tool root or ancestor must never redirect recursive cleanup.
    await inspect(homeDir, 'dir');
    for (const { tool: name, configDir, additional } of scopes) {
      diagnostic = '';
      category = name + ' directory';
      const inputs = TOOL_INPUTS[name];
      if (!inputs) continue;
      const rootPrefix = `${inputs.rootRelative}/`;
      const targetPath = relative => (relative === inputs.rootRelative || relative.startsWith(rootPrefix) ? path.join(configDir, relative.slice(rootPrefix.length)) : path.join(homeDir, relative));
      if (additional || name === 'opencode' || name === 'agent') await inspectAncestors(configDir);
      for (const relative of inputs.ancestors || []) await inspect(targetPath(relative), 'dir');
      for (const relative of inputs.dirs) {
        const target = targetPath(relative);
        if (!(await inspect(target, 'dir'))) continue;
        // Only extension roots are recursively removed by the legacy audit.
        // Do not inspect auth, transcripts or repository/task scopes here.
        if (relative === inputs.rootRelative || relative === '.agents') continue;
        for await (const child of await io.opendir(target)) {
          if (++entries > 10_000) throw unsafe();
          await inspect(path.join(target, child.name));
        }
      }
      for (const relative of inputs.opaque || []) await inspect(targetPath(relative), 'file');
      const jsonTargets = new Set(inputs.json.map(targetPath));
      const selected = additional ? {} : selectedXdgToolConfig(name, env);
      if (selected.file) {
        diagnostic = ' Tool ' + name + ', ' + selected.inlineKey.replace(/_CONTENT$/, '');
        reason = 'UNSAFE_TYPE';
        await inspectAncestors(selected.file);
        jsonTargets.add(selected.file);
      }
      if (selected.inline) {
        diagnostic = ' Tool ' + name + ', ' + selected.inlineKey;
        reason = 'TOO_LARGE';
        if (Buffer.byteLength(selected.inline) > CONFIG_MAX_BYTES) throw unsafe();
        reason = 'INVALID_FORMAT';
        validateJsonConfig(selected.inline, true);
      }
      const configTargets = [...jsonTargets, ...(inputs.text || []).map(targetPath), ...(name === 'codex' ? codexProfileConfigPaths({ configDir, fsImpl }) : [])];
      for (const target of configTargets) {
        const relative = [...inputs.json, ...(inputs.text || [])].find(input => targetPath(input) === target);
        const location = target === selected.file ? selected.inlineKey.replace(/_CONTENT$/, '') : relative ? (additional ? 'override/' + path.basename(relative) : '~/' + relative) : 'profile.config.toml';
        diagnostic = ' Tool ' + name + ', ' + location;
        category = name + (jsonTargets.has(target) ? ' JSON' : ' TOML');
        const info = await inspect(target, 'file');
        if (!info && target === selected.file) {
          reason = 'MISSING';
          throw unsafe();
        }
        if (!info) continue;
        reason = 'TOO_LARGE';
        if (info.size > BigInt(CONFIG_MAX_BYTES)) throw unsafe();
        reason = 'UNREADABLE';
        const handle = await io.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          if (identity(await handle.stat({ bigint: true })) !== identity(info)) throw unsafe();
          const content = await readBoundedConfig(handle);
          reason = 'INVALID_FORMAT';
          if (jsonTargets.has(target)) {
            if (!content.trim()) diagnostic += ' (empty JSON) regular file, ' + info.size + ' bytes, Unexpected end of JSON input';
            validateJsonConfig(content, target === selected.file || target.endsWith('.jsonc'));
          } else {
            // Validate the full document before building a repair plan.
            parseAgentConfigToml(content);
          }
          reason = 'CHANGED';
          if (identity(await handle.stat({ bigint: true })) !== identity(info)) throw unsafe();
        } finally {
          await handle.close();
        }
      }
      diagnostic = '';
      if (name === 'codex') {
        category = 'codex stock skills';
        reason = 'UNVERIFIED_STOCK';
        const directory = path.join(configDir, 'skills', '.system');
        const stock = await validateCodexStockSkills({ directory, fsImpl, allowPrevious: true }).catch(async error => {
          if (!(error instanceof CodexStockBaselineError)) throw error;
          for (const readManifest of [readStockManifest, () => publishedCodexStockManifest]) {
            if (!readManifest) continue;
            try {
              const manifest = await readManifest();
              if (manifest) return await validateCodexStockSkills({ directory, fsImpl, manifest });
            } catch {
              // Try the next independently verified stock baseline.
            }
          }
          if (!stockEnvironment?.HIVE_MIND_IMAGE_NATIVE_BIN || !stockEnvironment.BUN_INSTALL) throw error;
          const { tools } = await readAgenticCliState({ env: stockEnvironment, fsImpl });
          const digests = tools?.codex?.stockSkillDigests;
          if (!Array.isArray(digests) || !digests.length) throw error;
          return validatePreviousCodexStockSkills({ directory, fsImpl, digests });
        });
        for (const [target, version] of stock) snapshot.set(target, version);
      }
    }
    reason = 'CHANGED';
    category = 'audit snapshot';
    if (previous && (snapshot.size !== previous.size || [...snapshot].some(([target, value]) => previous.get(target) !== value))) throw unsafe();
    return snapshot;
  } catch (error) {
    if (error instanceof CodexStockBaselineError) throw error;
    const failure = unsafe();
    failure.code = reason;
    failure.configDiagnostic = (diagnostic + ' [' + category + ' ' + reason + ']').trim();
    failure.message += diagnostic + ' [' + category + ' ' + reason + ']';
    throw failure;
  }
}
