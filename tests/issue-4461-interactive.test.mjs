/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexEventHandlers } from '../src/lib/interactive/codex-events.mjs';
import { createAntigravityEventHandler } from '../src/lib/interactive/antigravity-events.mjs';
import { collectImagePayloads, createImageRenderer } from '../src/lib/interactive/image-render.mjs';
import { createSystemLifecycleHandlers } from '../src/lib/interactive/system-events.mjs';
import { formatInteractiveMcpServerStatus, getInteractiveMcpDiagnostics } from '../src/lib/interactive/mcp-status.mjs';

test('keep distinct image bytes sharing the same header and size, and report upload failure safely', async () => {
  const data = 'a'.repeat(64);
  const first = { type: 'image', data: data + 'AAAA' };
  const second = { type: 'image', data: data + 'BBBB' };
  const payloads = collectImagePayloads(first, second, { file: { base64: second.data, originalSize: 81 } });
  assert.deepEqual(
    payloads.map(p => p.base64),
    [first.data, second.data]
  );
  assert.equal(payloads[1].originalSize, 81);
  const logs = [];
  const renderer = createImageRenderer({
    uploader: {
      uploadImage() {
        throw new Error('private details');
      },
    },
    verbose: true,
    log: m => logs.push(m),
  });
  const body = await renderer.render(payloads);
  assert.match(body, /upload unavailable/);
  assert.doesNotMatch(body + logs.join(''), /private details|aaaaaa/);
});
test('terminal MCP failure overrides a connecting description, pending alone is not a failure', () => {
  const server = { name: 'playwright', status: 'error connecting' };
  assert.match(formatInteractiveMcpServerStatus(server), /unavailable/);
  assert.equal(getInteractiveMcpDiagnostics([server]).length, 1);
  assert.deepEqual(getInteractiveMcpDiagnostics([{ ...server, status: 'pending' }]), []);
});
test('a failed comment flush restores the outer processing state', async () => {
  const state = { commentQueue: [{}], isProcessing: true, activeThinking: {} };
  const events = createSystemLifecycleHandlers({
    state,
    owner: 'o',
    repo: 'r',
    prNumber: 1,
    processQueue: async () => {
      throw new Error('lost connection');
    },
  });
  await assert.rejects(events.finalizeThinkingGroup(), /lost connection/);
  assert.equal(state.isProcessing, true);
  assert.ok(state.activeThinking);
});
test('Codex commands show exit failures and MCP arguments and errors never publish image bytes', async () => {
  const posts = [];
  const handlers = createCodexEventHandlers({ state: {}, postComment: s => posts.push(s), imageRenderer: { section: async () => '' } });
  await handlers.handleCodexCommandExecution({ type: 'item.completed', item: { status: 'completed', exit_code: 1 } });
  assert.match(posts[0], /Status:\*\* `failed`/);
  const image = { type: 'image', data: 'sensitiveBytes' };
  await handlers.handleCodexMcpToolCall({ item: { arguments: image, error: { image }, result: image, status: 'completed' } });
  assert.doesNotMatch(posts[1], /sensitiveBytes/);
  assert.match(posts[1], /Status:\*\* `failed`/);
});
test('Antigravity marks failed responses and clears partial text before the next step', async () => {
  const posts = [],
    texts = [];
  const handler = createAntigravityEventHandler({ state: { eventsProcessed: 0 }, postComment: s => posts.push(s), handleAssistantText: (_, s) => texts.push(s), processQueue: async () => {} });
  for (const [state, textDelta] of [
    ['RUNNING', 'abandoned'],
    ['ERROR', ''],
    ['DONE', 'ok'],
  ])
    await handler({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state, text_delta: textDelta } });
  assert.deepEqual(texts, ['ok']);
  assert.match(posts[0], /failed/i);
});
