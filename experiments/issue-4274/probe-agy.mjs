import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { command as createCommand } from 'command-stream';
import { runAntigravitySession } from '../../src/lib/agents/tools/antigravity.mjs';
import { fetchAntigravityCatalogue } from '../../src/lib/models/catalogue-fetch.mjs';
import { findProcessesInDirectory } from '../../src/lib/sessions/survivors.mjs';

const run = promisify(execFile);
const command = process.argv[2] ?? 'agy';
const cwd = await mkdtemp(join(tmpdir(), 'hive-agy-4274-'));
const requests = [];
const server = createServer((request, reply) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  requests.push(pathname);
  request.resume();
  if (pathname.endsWith(':streamGenerateContent')) {
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.end('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n');
  } else {
    reply.writeHead(404);
    reply.end();
  }
});

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const settings = ['--settings', '{"modelProvider":"gemini"}'];
  const probe = async (label, args, disableUpdate = 'true', execute = (args, env) => run(command, args, { cwd, env })) => {
    const home = await mkdtemp(join(cwd, 'home-'));
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      GEMINI_API_KEY: 'loopback-fixture',
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      ...(disableUpdate && { AGY_CLI_DISABLE_AUTO_UPDATE: disableUpdate }),
    };
    const before = requests.length;
    const result = await execute(args, env).catch(error => ({ code: error.code || 1, stdout: error.stdout, stderr: error.stderr || error.message }));
    const updaters = (await findProcessesInDirectory({ dir: cwd })).filter(process => process.command.includes(' --bg-updater '));
    for (const { pid } of updaters) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    console.log(JSON.stringify({ label, code: result.code ?? 0, stdout: result.stdout?.trim(), stderr: result.stderr?.trim(), updaters: updaters.length, requests: requests.slice(before) }));
  };
  await probe('version', ['--version']);
  await probe('models', [...settings, 'models']);
  await probe('Hive Mind catalogue', [], null, async (_args, env) => {
    const result = await fetchAntigravityCatalogue({ env: { ...env, ANTIGRAVITY_PATH: command }, run: (file, args, options) => run(file, args, { ...options, cwd }) });
    if (result.status !== 'ok') throw new Error(result.error);
    return {
      stdout: result.models
        .filter(({ id }) => id.includes('hydrogen'))
        .map(({ id }) => id)
        .join(', '),
    };
  });
  await probe('updater enabled', [...settings, '--model', 'gemini-3.8-flash-medium', '--print=Reply OK'], null);
  await probe('Hive Mind session', [...settings, '--model', 'gemini-3.8-flash-medium', '--print=Reply OK'], null, async (args, env) => {
    const result = await runAntigravitySession({ command, invocation: { args, input: '', format: 'text' }, cwd, env, createCommand });
    return { code: result.success ? 0 : 1, stdout: result.resultSummary, stderr: result.errorInfo?.message };
  });
  for (const [model, effort] of [
    ['gemini-4-hydrogen-high', 'high'],
    ['gemini-4-hydrogen-high', 'low'],
    ['gemini-4-hydrogen', 'high'],
    ['gemini-4-hydrogen', 'max'],
    ['gemini-4-hydrogen-xhigh', 'max'],
    ['gemini-3.8-flash-medium', 'high'],
    ['gemini-2.5-flash', 'high'],
    ['hygrogen', 'high'],
    [null, 'high'],
  ]) {
    // eslint-disable-next-line no-await-in-loop -- independent, sequential native CLI probes
    await probe(`${model} / ${effort}`, [...settings, ...(model ? ['--model', model] : []), '--effort', effort, '--print=Reply OK']);
  }
} finally {
  server.close();
  await rm(cwd, { recursive: true, force: true });
}
