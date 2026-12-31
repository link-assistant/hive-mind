import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// 0.180 supports explicit CLI flags, including effort and summary on resume.
// Keep older binaries working and never guess for a custom wrapper.
const cliVersion = /^(codex-cli (\d{1,9})\.(\d{1,9})\.\d{1,9})(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/;

export function codexCliVersion(version) {
  const match = typeof version === 'string' && cliVersion.exec(version.trim());
  return match ? match[1] : null;
}

export function supportsCodexFlags(version) {
  const match = typeof version === 'string' && cliVersion.exec(version.trim());
  return !!match && (Number(match[2]) > 0 || Number(match[3]) >= 180);
}

export async function nativeCodexFlags(binary = 'codex', env = process.env, log) {
  let reason = 'unrecognized response';
  try {
    const { stdout } = await promisify(execFile)(binary, ['--version'], { env, timeout: 5000, maxBuffer: 8192 });
    if (cliVersion.test(stdout.trim())) return supportsCodexFlags(stdout);
  } catch (error) {
    reason = error.killed ? 'timeout' : ['ENOENT', 'EACCES'].includes(error.code) ? error.code : 'probe failed';
  }
  await log?.(`Codex version unavailable (${reason}). Using legacy reasoning and tier settings.`, { verbose: true, level: 'warning' });
  return false;
}

export function reasoningFlags(native, effort, summary = true) {
  const flags = [];
  if (effort) flags.push(...(native ? ['--effort', effort] : ['-c', 'model_reasoning_effort=' + effort]));
  if (summary) flags.push(...(native ? ['--reasoning-summary', 'auto'] : ['-c', 'model_reasoning_summary=auto']));
  return flags;
}

export function tierFlags(native, config, resume = false) {
  // 0.180 rejects this option on resume even before the subcommand.
  // A resumed thread inherits its existing tier.
  if (native && resume) return [];
  const tier = /^service_tier=(default|flex|fast|ultrafast)$/.exec(config[1]);
  return native && tier ? ['--service-tier', tier[1]] : config;
}
