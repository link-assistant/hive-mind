import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// 0.180 supports explicit CLI flags, including effort and summary on resume.
// Keep older binaries working and never guess for a custom wrapper.
export function supportsCodexFlags(version) {
  const match = /^codex-cli (\d+)\.(\d+)\./.exec(String(version).trim());
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 180);
}

export async function nativeCodexFlags(binary = 'codex', env = process.env) {
  try {
    const { stdout } = await promisify(execFile)(binary, ['--version'], { env, timeout: 5000, maxBuffer: 8192 });
    return supportsCodexFlags(stdout);
  } catch {
    return false;
  }
}

export function reasoningFlags(native, effort, summary = true) {
  const flags = [];
  if (effort) flags.push(...(native ? ['--effort', effort] : ['-c', 'model_reasoning_effort=' + effort]));
  if (summary) flags.push(...(native ? ['--reasoning-summary', 'auto'] : ['-c', 'model_reasoning_summary=auto']));
  return flags;
}

export function tierFlags(native, config) {
  const tier = /^service_tier=(default|flex|fast|ultrafast)$/.exec(config[1]);
  return native && tier ? ['--service-tier', tier[1]] : config;
}
