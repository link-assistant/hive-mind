import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Use the same entry point for library callers, including SSH, TTYs and approval checks.
export function runHiveManager(args, { env = process.env, stdio = 'inherit', signal } = {}) {
  return spawn('bash', [fileURLToPath(new URL('../cli.sh', import.meta.url)), ...args], { env, stdio, signal });
}
