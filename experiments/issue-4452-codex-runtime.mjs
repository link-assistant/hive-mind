import process from 'node:process';
import console from 'node:console';
// Read the runtime's resolved settings in an isolated home. No model or tool
// turns, external credentials, or child-agent requests are used in this probe.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const key = 'max_concurrent_threads_per_session';
export async function inspectRuntime(home) {
  const child = spawn('codex', ['app-server'], { cwd: home, env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH, TOKIO_WORKER_THREADS: '1', RAYON_NUM_THREADS: '1' }, stdio: ['pipe', 'pipe', 'ignore'] });
  const done = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const send = (method, id, params) => child.stdin.write(JSON.stringify({ method, id, params }) + '\n');
  send('initialize', 1, { clientInfo: { name: 'hive_evidence', title: 'Hive Mind', version: '1.0.0' } });
  try {
    for await (const line of lines) {
      const data = JSON.parse(line);
      if (data.error) throw new Error('Codex configuration read failed ' + data.error.code);
      if (data.id === 1) send('config/read', 2, { includeLayers: false });
      if (data.id === 2) {
        const { config } = data.result;
        return { limit: config.agents?.[key], v2: config.features?.multi_agent_v2?.[key] };
      }
    }
    throw new Error('Missing app-server response');
  } finally {
    child.stdin.end();
    child.kill();
    await done;
  }
}

if (import.meta.main) {
  const home = await mkdtemp(join(tmpdir(), 'codex-read-'));
  try {
    for (const [limit, v2] of [[256], [12], [12, 4]]) {
      await writeFile(join(home, 'config.toml'), '[agents]\n' + key + '=' + limit + '\n' + (v2 ? '[features.multi_agent_v2]\n' + key + '=' + v2 + '\n' : ''));
      const result = await inspectRuntime(home);
      console.log(result);
      assert.deepEqual(result, { limit, v2 });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
