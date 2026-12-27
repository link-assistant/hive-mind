import { EXIT_CODE_SOLVE_NO_CHANGES } from '../../lib/cli/solve/exit-codes.mjs';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

import { hostingEnvironment, hostingEnvNames, parseCloudUrl } from '../../lib/git-hosting/hosts.mjs';

export function workerEnvironment(url, source = process.env) {
  const provider = parseCloudUrl(url)?.provider || 'github';
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => !hostingEnvNames.includes(name) && !/^(?:TELEGRAM_|HIVE_ORCHESTRATOR_|HIVE_MIND_(?:TELEGRAM_|CONFIGURATION_FILE))/.test(name)));
  return { ...env, ...hostingEnvironment(provider, source) };
}

// Keep the item in SolveQueue.processing for the lifetime of the solve, so
// admission, balancing and idle shutdown all see the same work in flight.
export async function runSolve(item, signal) {
  const script = fileURLToPath(new URL(`../../cli/${item.command || 'solve'}.mjs`, import.meta.url));
  const child = spawn(process.execPath, [script, ...item.args], { signal, env: workerEnvironment(item.url), stdio: ['ignore', 'inherit', 'inherit'] });
  item.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
  item.sessionOutcome = { exitCode: item.exitCode, noChanges: item.exitCode === EXIT_CODE_SOLVE_NO_CHANGES };
  return { success: item.exitCode === 0 || item.exitCode === EXIT_CODE_SOLVE_NO_CHANGES, sessionId: item.id, error: `${item.command || 'solve'} exited with code ${item.exitCode}` };
}

export function launchOperation({ command, args, url, mode, address, token }) {
  const env = workerEnvironment(url);
  if (token) env.HIVE_ORCHESTRATOR_TOKEN = token;
  const script = new URL(`../../cli/${command}.mjs`, import.meta.url);
  const argv = [...args, `--use-orchestrator=${address}`];
  if (command === 'hive' && mode === 'cli') {
    return spawn(process.execPath, [fileURLToPath(script), ...argv], { env, stdio: ['ignore', 'inherit', 'inherit'] });
  }
  // Hive owns its logger, process.argv, signal handlers and exit code. A worker
  // isolates those globals without starting a Hive process for each request.
  if (command === 'hive') argv.push(`--orchestrator-mode=${mode}`);
  return new Worker(script, { argv, env, execArgv: [] });
}
