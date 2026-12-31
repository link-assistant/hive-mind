import { constants, promises as fs } from 'node:fs';
import { isDeepStrictEqual, TextDecoder } from 'node:util';
import { validRouterToken } from './isolation.mjs';
import { isAbsolute } from 'node:path';
import { hosts, hostingEnvironment, forkWorkspace } from '../git-hosting/hosts.mjs';
import { credentials } from '../git-hosting/transport.mjs';

// Router 0.125.4 accepts a nonempty owner/repo pair and matches it literally.
// An empty list means unrestricted access. GitHub owners cannot contain dots.
export const NO_GITHUB_REPO = 'no-github.invalid/none';

// JSON.parse keeps just the last occurrence of a key, including equivalent
// escape spellings. Count members in the source and in the resulting objects.
// Syntax validation is left to JSON.parse. A colon inside a string is data.
function parseGrants(text) {
  let members = 0;
  const grants = JSON.parse(text, function (key, value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) members += Object.keys(value).length;
    return value;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') members--;
  }
  if (members !== 0) throw new Error();
  return grants;
}

async function readGrants(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error();
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new Error();
    return parseGrants(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } finally {
    await handle.close();
  }
}

// Only the launcher reads the operator's grants. Never inherit a personal
// login, pass the whole file to a task, or report a JSON error containing it.
export async function routerHostingGrant(target, env, prepared) {
  const name = target?.provider;
  if (!name || name === 'github') return null;
  if (name !== 'gitlab' && name !== 'bitbucket') throw new Error('Unsupported Router hosting provider.');
  const host = hosts[name];
  const file = env.HIVE_MIND_ROUTER_HOSTING_FILE;
  const key = [host.hostname, target.owner, target.repo].filter(Boolean).join('/');
  // Re-read before acquiring the lease and again before Docker preparation.
  // A cached grant is only a comparison point, never a source of credentials.
  const invalid = 'Router isolation requires a dedicated ' + host.displayName + ' credential for the exact target in HIVE_MIND_ROUTER_HOSTING_FILE.';
  let entry;
  let vars;
  try {
    if (!target.valid || !target.owner || !isAbsolute(file)) throw new Error();
    const grants = await readGrants(file);
    entry = grants[key];
    vars = hostingEnvironment(name, entry);
    const { token } = credentials(name, vars);
    const secrets = Object.keys(vars).filter(field => /TOKEN$|PASSWORD$/u.test(field));
    if (secrets.length !== 1 || !validRouterToken(token) || Object.values(vars).some(value => typeof value !== 'string' || !value.trim() || /[\r\n\0]/u.test(value))) throw new Error();
    if (name === 'bitbucket') {
      if (vars.BITBUCKET_API_TOKEN && !vars.BITBUCKET_EMAIL) throw new Error();
      if (vars.BITBUCKET_APP_PASSWORD && !vars.BITBUCKET_USERNAME) throw new Error();
      forkWorkspace(vars);
    }
  } catch {
    throw new Error(invalid);
  }
  const external = Boolean(env.HIVE_MIND_ROUTER_URL?.trim());
  const modelToken = entry.HIVE_MIND_ROUTER_TOKEN;
  if (external && (!validRouterToken(modelToken) || modelToken === env.HIVE_MIND_ROUTER_TOKEN?.trim() || modelToken === credentials(name, vars).token)) throw new Error('Router isolation requires a separate external model token in the hosting grant.');
  const grant = { key, vars, modelToken: external ? modelToken : undefined };
  if (prepared && !isDeepStrictEqual(prepared, grant)) throw new Error(invalid);
  return grant;
}

export function routerHostingEnv(env, grant) {
  return grant ? { ...env, HIVE_MIND_ROUTER_GITHUB: '0', HIVE_MIND_ROUTER_TOKEN: grant.modelToken } : env;
}
