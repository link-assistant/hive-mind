import { constants, promises as fs } from 'node:fs';
import { isAbsolute } from 'node:path';
import { hosts, hostingEnvironment, forkWorkspace } from '../git-hosting/hosts.mjs';
import { credentials } from '../git-hosting/transport.mjs';

// Router 0.125.4 accepts a nonempty owner/repo pair and matches it literally.
// An empty list means unrestricted access. GitHub owners cannot contain dots.
export const NO_GITHUB_REPO = 'no-github.invalid/none';

async function readGrants(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error();
    return JSON.parse(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }
}

// Only the launcher reads the operator's grants. Never inherit a personal
// login, pass the whole file to a task, or report a JSON error containing it.
export async function routerHostingGrant(target, env, prepared) {
  const name = target?.provider;
  if (!name || name === 'github') return null;
  const host = hosts[name];
  const file = env.HIVE_MIND_ROUTER_HOSTING_FILE;
  const key = [host.hostname, target.owner, target.repo].filter(Boolean).join('/');
  if (prepared && prepared.key === key && target.valid) return prepared;
  let entry;
  let vars;
  try {
    if (!target.valid || !target.owner || !isAbsolute(file)) throw new Error();
    const grants = await readGrants(file);
    entry = grants[key];
    vars = hostingEnvironment(name, entry);
    const { token } = credentials(name, vars);
    const secrets = Object.keys(vars).filter(field => /TOKEN$|PASSWORD$/u.test(field));
    if (secrets.length !== 1 || !token || Object.values(vars).some(value => typeof value !== 'string' || !value.trim() || /[\r\n\0]/u.test(value))) throw new Error();
    if (name === 'bitbucket') {
      if (vars.BITBUCKET_API_TOKEN && !vars.BITBUCKET_EMAIL) throw new Error();
      forkWorkspace(vars);
    }
  } catch {
    throw new Error(`Router isolation requires a dedicated ${host.displayName} credential for the exact target in HIVE_MIND_ROUTER_HOSTING_FILE.`);
  }
  const external = Boolean(env.HIVE_MIND_ROUTER_URL?.trim());
  const modelToken = entry.HIVE_MIND_ROUTER_TOKEN;
  if (external && (typeof modelToken !== 'string' || !modelToken.trim() || /\s/u.test(modelToken) || modelToken === env.HIVE_MIND_ROUTER_TOKEN || modelToken === credentials(name, vars).token)) throw new Error('Router isolation requires a separate external model token in the hosting grant.');
  return { key, vars, modelToken: external ? modelToken : undefined };
}

export function routerHostingEnv(env, grant) {
  return grant ? { ...env, HIVE_MIND_ROUTER_GITHUB: '0', HIVE_MIND_ROUTER_TOKEN: grant.modelToken } : env;
}
