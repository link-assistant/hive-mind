import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { DEADLINE_MS, stopRuntimeProbe, withRuntimeProbe } from '../src/lib/agents/runtime-probe.mjs';
import { captureCodexStockSkills } from '../src/lib/agents/codex/stock/skills.mjs';

const command = process.argv[2];
if (!command) throw new Error('Provide the path to the Codex executable.');

await withRuntimeProbe(async ({ home, cwd, env }) => {
  const grouped = process.platform !== 'win32';
  const child = spawn(command, ['-c', 'features.remote_plugin=false', '-c', 'features.plugins=false', '-c', 'features.apps=false', '-c', 'cli_auth_credentials_store="file"', 'app-server'], {
    cwd,
    env,
    detached: grouped,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal: AbortSignal.timeout(DEADLINE_MS),
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  const stockDirectory = path.join(home, '.codex', 'skills', '.system');
  const lines = createInterface({ input: child.stdout });
  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
  let bytes = 0;
  child.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) child.kill('SIGKILL');
  });
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.stdin.once('error', reject);
      child.once('exit', () => reject(new Error('Codex exited before returning its skill list.')));
      lines.on('line', line => {
        try {
          const response = JSON.parse(line);
          if (response.error) reject(new Error('Codex rejected the skill probe.'));
          if (response.id === 1) {
            send({ method: 'initialized' });
            send({ id: 2, method: 'skills/list', params: { cwds: [cwd], forceReload: true } });
          }
          if (response.id === 2) resolve(response.result);
        } catch (error) {
          reject(error);
        }
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'hive-stock-runtime-gate', version: '1.0.0' } } });
    });
    const { files } = await captureCodexStockSkills({ directory: stockDirectory });
    const materialized = Object.keys(files).filter(file => path.basename(file) === 'SKILL.md');
    const discovered = result.data.flatMap(entry => entry.skills).map(skill => ({ file: skill.path.startsWith(`${stockDirectory}${path.sep}`) ? path.relative(stockDirectory, skill.path) : '(outside stock directory)', scope: skill.scope, enabled: skill.enabled }));
    console.log(JSON.stringify({ materialized, discovered, errors: result.data.reduce((count, entry) => count + entry.errors.length, 0) }, null, 2));
  } finally {
    lines.close();
    child.stdin.end();
    await stopRuntimeProbe(child, closed, grouped);
  }
});
