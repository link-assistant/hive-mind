/* global AbortSignal, Bun, Response, URL, console, fetch, process */
// Requires the released Router image locally. The provider and client remain on container loopback.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildRouterSidecarRunArgs } from '../../src/router-sidecar.lib.mjs';
import { resolveRouterSidecarImage, ROUTER_DATA_MOUNT } from '../../src/router-isolation.lib.mjs';

async function exerciseRouter() {
  const { default: assert } = await import('node:assert/strict');
  const base = `http://127.0.0.1:${process.env.ROUTER_PORT}`;
  const output = 'synthetic-response-for-recording';
  await Bun.write(`${process.env.CLAUDE_CODE_HOME}/.credentials.json`, JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-fixture-token' } }));
  const tokenResult = Bun.spawnSync(['router', 'tokens', 'issue', '--label', 'synthetic', '--ttl-hours', '1', '--client', 'claude']);
  assert.equal(tokenResult.exitCode, 0, tokenResult.stderr.toString());
  const token = tokenResult.stdout.toString().trim();
  assert.match(token, /^la_sk_/u);
  const provider = Bun.serve({
    hostname: '127.0.0.1',
    port: 4000,
    fetch(request) {
      if (new URL(request.url).pathname !== '/v1/messages') return new Response(null, { status: 404 });
      const message = { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } };
      const events = [{ type: 'message_start', message }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: output } }, { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' }];
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const router = Bun.spawn(['router', 'serve', '--host', '127.0.0.1', '--verbose'], { stdout: 'inherit', stderr: 'inherit' });
  try {
    let response;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      assert.equal(router.exitCode, null, 'Router exited during startup');
      response = await fetch(`${base}/api/health`).catch(() => undefined);
      if (response?.ok) break;
      await Bun.sleep(100);
    }
    assert.ok(response?.ok, 'Router should be healthy');
    const request = 'synthetic-prompt-for-recording';
    const result = await fetch(`${base}/api/services/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'user-agent': 'claude-cli/2.1.259', 'x-claude-code-session-id': 'synthetic' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, max_tokens: 16, messages: [{ role: 'user', content: request }] }),
    });
    const body = await result.text();
    assert.equal(result.status, 200, body);
    assert.ok(body.includes(output));
    const recording = Bun.file(`${process.env.DATA_DIR}/codex-conversations.lino`);
    if (process.env.CONVERSATION_RECORD) {
      let contents = '';
      for (let attempt = 0; attempt < 50; attempt += 1) {
        contents = await recording.text().catch(() => '');
        if (contents.includes(output)) break;
        await Bun.sleep(100);
      }
      assert.ok(contents.includes(request));
      assert.ok(contents.includes(output));
      assert.equal(contents.includes(token), false);
    } else {
      assert.equal(await recording.exists(), false);
    }
  } finally {
    router.kill();
    await router.exited;
    provider.stop(true);
  }
}

const execute = promisify(execFile);
const uid = process.getuid();
const gid = process.getgid();
const image = resolveRouterSidecarImage({ HIVE_MIND_ROUTER_RECORD_CONVERSATIONS: '1' });
const fixtureEnv = ['HOME=/data/router', 'ROUTER_PORT=8080', 'CLAUDE_CODE_HOME=/data/router/claude', 'UPSTREAM_PROVIDER=anthropic', 'UPSTREAM_BASE_URL=http://127.0.0.1:4000'];
for (const enabled of ['0', '1']) {
  const env = { HIVE_MIND_ROUTER_RECORD_CONVERSATIONS: enabled };
  const args = buildRouterSidecarRunArgs({ image, tokenSecret: 'synthetic-unused', env });
  const routerEnv = args.flatMap((entry, index) => {
    if (entry !== '--env') return [];
    const value = args[index + 1];
    return /^(DATA_DIR|TOKEN_SECRET|CONVERSATION_RECORD)=/u.test(value) ? ['--env', value] : [];
  });
  const dockerRun = ['run', '--rm', '--pull', 'never', '--network', 'none', '--cap-drop', 'ALL', '--user', `${uid}:${gid}`, '--tmpfs', `${ROUTER_DATA_MOUNT}:uid=${uid},gid=${gid},mode=0700`];
  dockerRun.push(...routerEnv, ...fixtureEnv.flatMap(value => ['--env', value]));
  dockerRun.push('--entrypoint', 'bun', image, '-e', `await (${exerciseRouter})()`);
  const result = await execute('docker', dockerRun, { maxBuffer: 128 * 1024, signal: AbortSignal.timeout(30_000) });
  if (enabled === '1') assert.match(result.stdout + result.stderr, /Conversation recording enabled/u);
}
console.log('Router recorded the loopback prompt and response only when HTTP recording was enabled.');
