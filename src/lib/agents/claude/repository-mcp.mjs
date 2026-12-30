import fs from 'node:fs/promises';
import path from 'node:path';
import { readRegularFileText } from '../../config/regular-file.mjs';
import { parseConfigContent } from '../../config/json-config.mjs';
const MAX_DECLARATION_BYTES = 256 * 1024;

export const isWithin = (candidate, root) => {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};

export const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Read a small JSON file that must resolve inside `root`; null when absent or unsafe. */
export const readContainedJson = async (file, root) => {
  try {
    const [canonical, canonicalRoot] = await Promise.all([fs.realpath(file), fs.realpath(root)]);
    if (!isWithin(canonical, canonicalRoot)) return { error: `${path.relative(root, file)} resolves outside the checkout` };
    const info = await fs.stat(canonical);
    if (!info.isFile() || info.size > MAX_DECLARATION_BYTES) return { error: `${path.relative(root, file)} is not a regular file under ${MAX_DECLARATION_BYTES} bytes` };
    const text = await readRegularFileText(canonical);
    if (!text?.trim() || Buffer.byteLength(text) > MAX_DECLARATION_BYTES) return { error: 'Empty, changed or oversized repository declaration' };
    return { value: parseConfigContent(text, { allowComments: false }) };
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    return { error: `${path.relative(root, file)} could not be parsed` };
  }
};

/**
 * MCP servers the repository declares in `.mcp.json`. Server definitions are
 * returned as written; Claude Code expands `${VAR}` references itself.
 */
export async function readRepositoryMcpServers({ projectDir } = {}) {
  if (!projectDir) return { servers: {}, warnings: [] };
  const { value, error } = await readContainedJson(path.join(projectDir, '.mcp.json'), projectDir);
  if (error) return { servers: {}, warnings: [`${error}; repository MCP servers were not loaded.`] };
  const servers = {};
  const warnings = value?.mcpServers !== undefined && !isPlainObject(value.mcpServers) ? ['Invalid repository mcpServers object. Check .mcp.json.'] : [];
  for (const [name, server] of Object.entries(isPlainObject(value?.mcpServers) ? value.mcpServers : {})) {
    if (isPlainObject(server) && (typeof server.command === 'string' || typeof server.url === 'string')) servers[name] = server;
    else warnings.push(`.mcp.json server '${String(name).slice(0, 80)}' has no command or url and was ignored.`);
  }
  return { servers, warnings };
}

/**
 * Merge operator and repository MCP servers. The operator registration wins on
 * a name clash, so a checkout cannot replace the default Playwright server or
 * any other host-approved server.
 */
export function mergeRepositoryMcpServers({ operatorServers = {}, repositoryServers = {}, exclude = () => false }) {
  const merged = {};
  const added = [];
  const shadowed = [];
  for (const [name, server] of Object.entries(operatorServers)) if (!exclude(name)) merged[name] = server;
  for (const [name, server] of Object.entries(repositoryServers)) {
    if (exclude(name)) continue;
    if (Object.hasOwn(operatorServers, name)) shadowed.push(name);
    else {
      merged[name] = server;
      added.push(name);
    }
  }
  return { servers: merged, added, shadowed };
}
