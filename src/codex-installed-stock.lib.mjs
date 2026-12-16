/** Establish the upstream Codex stock catalog in an empty, credential-free home. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readCodexStockManifest } from './codex-runtime-probe.lib.mjs';
import { verifyStockCodexCommand } from './native-codex-command.lib.mjs';

let cached;

async function fileRevision(file) {
  const info = await fs.stat(file, { bigint: true });
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export async function getInstalledCodexStockManifest(env) {
  const command = path.join(env.BUN_INSTALL, 'bin', 'codex');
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
  const revision = `${entrypoint}:${launcherRevision}:${packageRevision}`;
  if (cached?.revision === revision) return cached.manifest;
  const manifest = verifyStockCodexCommand({ command, searchPath: env.PATH, env }).then(runtime => {
    if (!runtime) throw new Error('The rolling Codex command is not an upstream package.');
    return readCodexStockManifest({ ...runtime, searchPath: env.PATH });
  });
  cached = { revision, manifest };
  try {
    return await manifest;
  } catch (error) {
    if (cached?.manifest === manifest) cached = undefined;
    throw error;
  }
}
