import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parseConfigContent } from './json-config.lib.mjs';

const run = promisify(execFile);

export const OPENCODE_CAPABILITY_FIELDS = Object.freeze({
  agents: 'custom-agent',
  commands: 'custom-command',
  reference: 'global-instructions',
  references: 'global-instructions',
  automations: 'custom-command',
  shell: 'custom-command',
  formatter: 'custom-command',
  lsp: 'custom-command',
});

export const isOpenCodeV2 = version => /^(?:opencode v)?2\./u.test(String(version ?? '').trim());

export async function detectOpenCodeV2(command, env = process.env) {
  if (command === 'opencode' && env.HIVE_MIND_OPENCODE_VERSION) return isOpenCodeV2(env.HIVE_MIND_OPENCODE_VERSION);
  try {
    const { stdout } = await run(command, ['--version'], { env, timeout: 5000, maxBuffer: 16 * 1024 });
    return isOpenCodeV2(stdout);
  } catch {
    return false;
  }
}

// V2 stores automations beside history and credentials in the shared SQLite
// database. Disable their creation and scheduling in task and image processes.
export const buildOpenCodePrivateConfig = content => JSON.stringify({ ...parseConfigContent(content ?? ''), automations: false, update: 'disable' });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(buildOpenCodePrivateConfig(process.env.OPENCODE_CONFIG_CONTENT));
}
