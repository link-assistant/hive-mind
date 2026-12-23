import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { command as createCommand } from 'command-stream';

// Use the checked-out dependencies so the probe can run without network access.
globalThis.use = name => import(name.replace(/@[^/]+$/, ''));
const { buildAntigravityInvocation, readAntigravityCapabilities, runAntigravitySession } = await import('../../src/lib/agents/tools/antigravity.mjs');
const { buildRouterTaskEnv } = await import('../../src/lib/router/isolation.mjs');
const { ROUTER_ROUTE_DIALECTS } = await import('../../src/lib/router/routes.mjs');

const execFileAsync = promisify(execFile);
const routerPath = resolve(process.argv[2]);
const antigravityPath = resolve(process.argv[3]);
const portProbe = createServer().listen(0, '127.0.0.1');
await once(portProbe, 'listening');
const port = portProbe.address().port;
await promisify(portProbe.close.bind(portProbe))();
const baseUrl = `http://127.0.0.1:${port}`;
const workdir = await mkdtemp(join(tmpdir(), 'hive-agy-router-'));
const env = { PATH: process.env.PATH, HOME: workdir, DATA_DIR: workdir, TOKEN_SECRET: 'router-loopback-fixture-secret', ROUTER_HOST: '127.0.0.1', ROUTER_PORT: String(port), ADMIN_KEY: 'router-loopback-fixture-admin-key' };
const router = spawn(routerPath, ['--home', workdir, 'serve'], { cwd: workdir, env, stdio: 'ignore' });
const exited = once(router, 'exit');
exited.catch(() => {});
try {
  for (let attempt = 0; ; attempt++) {
    const health = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (health?.ok) break;
    if (attempt === 29 || router.exitCode !== null) throw new Error('Router probe server did not start');
    await delay(250);
  }
  const argv = { model: 'gemini-3.8-flash-medium' };
  const invocation = buildAntigravityInvocation({ capability: await readAntigravityCapabilities(antigravityPath), argv, prompt: 'Reply with OK.', settings: { modelProvider: 'gemini' } });
  for (const [label, client, expected] of [
    ['generic', [], /no managed-client binding/i],
    ['gemini', ['--client', 'gemini'], /not advertised by any subscription|consumer.*(denied|blocked)|client.*evidence|unsupported client/i],
  ]) {
    const { stdout } = await execFileAsync(routerPath, ['tokens', 'issue', '--label', label, ...client], { cwd: workdir, env, timeout: 5000 });
    const taskEnv = buildRouterTaskEnv({ tool: 'antigravity', baseUrl, token: stdout.trim(), githubMode: 'off', dialect: ROUTER_ROUTE_DIALECTS.canonical });
    const result = await runAntigravitySession({ command: antigravityPath, invocation, cwd: workdir, env: { PATH: env.PATH, HOME: workdir, ...taskEnv }, argv, createCommand });
    const message = result.errorInfo?.message?.replace(/la_sk_[\w.-]+/g, '<redacted>');
    console.log(JSON.stringify({ client: label, success: result.success, message }));
    assert.equal(result.success, false);
    assert.match(message, expected);
  }
  await assert.rejects(execFileAsync(routerPath, ['tokens', 'issue', '--client', 'antigravity'], { cwd: workdir, env, timeout: 5000 }), /unknown Router client kind/i);
  console.log(JSON.stringify({ client: 'antigravity', supported: false }));
} finally {
  if (router.exitCode === null) router.kill();
  await exited.catch(() => {});
  await rm(workdir, { recursive: true, force: true });
}
