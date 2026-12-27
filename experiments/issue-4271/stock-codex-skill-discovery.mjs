/** Compare bundled Codex skill files and app-server discovery in a disposable home. */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { withRuntimeProbe, stopRuntimeProbe } from '../../src/lib/agents/runtime-probe.mjs';
import { captureCodexStockSkills } from '../../src/lib/agents/codex/stock/skills.mjs';

await withRuntimeProbe(async ({ home, cwd, env }) => {
  const child = spawn(process.argv[2] ?? 'codex', ['-c', 'features.remote_plugin=false', '-c', 'features.plugins=false', '-c', 'features.apps=false', 'app-server'], {
    cwd,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal: AbortSignal.timeout(10_000),
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'hive-mind-stock-skill-discovery', version: '1.0.0' } } }) + '\n');
  try {
    for await (const line of lines) {
      const { id, result } = JSON.parse(line);
      if (id === 1) {
        child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
        child.stdin.write(JSON.stringify({ id: 2, method: 'skills/list', params: { cwds: [cwd], forceReload: true } }) + '\n');
      }
      if (id !== 2) continue;
      const directory = path.join(home, '.codex/skills/.system');
      const manifest = await captureCodexStockSkills({ directory });
      console.log(JSON.stringify({ files: Object.keys(manifest.files).filter(file => file.endsWith('/SKILL.md')), skills: result?.data?.[0]?.skills?.map(({ name, path: file, scope, enabled, pluginId }) => ({ name, file: path.relative(home, file), scope, enabled, pluginId })) }, null, 2));
      break;
    }
  } finally {
    lines.close();
    child.stdin.end();
    await stopRuntimeProbe(child, closed, true);
  }
});
