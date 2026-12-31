/** Establish the upstream Codex stock catalog in an empty, credential-free home. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readCodexStockManifest } from './runtime-probe.mjs';
import { verifyStockCodexCommand } from '../native/native-codex-command.mjs';

let cached;

async function fileRevision(file) {
  const info = await fs.stat(file, { bigint: true });
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

async function commandRevision(command) {
  const entrypoint = await fs.realpath(command);
  // The npm package can keep its JavaScript launcher while changing which
  // platform-specific Codex build it depends on.
  const packageManifest = path.resolve(path.dirname(entrypoint), '../package.json');
  const [launcherRevision, packageRevision] = await Promise.all([
    fileRevision(entrypoint),
    fileRevision(packageManifest).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    }),
  ]);
  return `${entrypoint}:${launcherRevision}:${packageRevision}`;
}

export async function getInstalledCodexStockManifest(env) {
  const command = path.join(env.BUN_INSTALL, 'bin', 'codex');
  const revision = await commandRevision(command);
  const searchPath = env.PATH ?? process.env.PATH;
  if (cached?.revision === revision && cached.searchPath === searchPath) return cached.manifest;
  const manifest = verifyStockCodexCommand({ command, searchPath: env.PATH, env })
    .then(runtime => {
      if (!runtime) throw new Error('The rolling Codex command is not an upstream package.');
      return readCodexStockManifest({ ...runtime, searchPath });
    })
    .then(async result => {
      if ((await commandRevision(command)) !== revision) throw new Error('The Codex installation changed during discovery.');
      return result;
    });
  cached = { revision, searchPath, manifest };
  try {
    return await manifest;
  } catch (error) {
    if (cached?.manifest === manifest) cached = undefined;
    throw error;
  }
}
