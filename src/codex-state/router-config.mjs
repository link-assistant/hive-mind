/** Merge only the router's provider into the private task configuration. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parse, stringify } from 'smol-toml';

export async function mergeRouterCodexConfig(home, providerToml) {
  const codexHome = path.join(home, '.codex');
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(codexHome)).isDirectory()) throw new Error('The task Codex home must be a directory.');
  const file = path.join(codexHome, 'config.toml');
  const existing = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  let input = '';
  if (existing) {
    try {
      if (!(await existing.stat()).isFile()) throw new Error('The task Codex config must be a regular file.');
      input = await existing.readFile('utf8');
    } finally {
      await existing.close();
    }
  }
  const config = parse(input, { integersAsBigInt: 'asNeeded' });
  const provider = parse(providerToml);
  const id = provider.model_provider;
  const entry = provider.model_providers?.[id];
  if (typeof id !== 'string' || !id.trim() || !Object.hasOwn(provider.model_providers ?? {}, id) || Object.keys(provider.model_providers).length !== 1 || typeof entry?.name !== 'string' || !entry.name.trim() || typeof entry.base_url !== 'string' || !entry.base_url.trim()) {
    throw new Error('Expected one complete router provider.');
  }
  config.model_provider = id;
  config.model_providers = { ...config.model_providers, ...provider.model_providers };
  const { uid, gid } = await fs.stat(home);
  const staged = path.join(codexHome, `.router-config-${randomUUID()}`);
  try {
    await fs.writeFile(staged, stringify(config), { flag: 'wx', mode: 0o600 });
    await fs.chown(staged, uid, gid);
    await fs.rename(staged, file);
    await fs.chown(codexHome, uid, gid);
  } finally {
    await fs.rm(staged, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await mergeRouterCodexConfig(process.argv[2], process.argv[3]);
  } catch {
    console.error('Could not merge the router provider into the task Codex configuration.');
    process.exitCode = 1;
  }
}
