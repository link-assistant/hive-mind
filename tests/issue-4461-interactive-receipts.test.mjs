/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInteractiveHandler } from '../src/lib/github/comments/interactive-mode.mjs';
import { createImageUploader } from '../src/lib/github/comments/interactive-image-upload.mjs';
import { execFileAsync } from '../src/lib/github/comments/interactive-mode.shared.mjs';

const options = { owner: 'org', repo: 'project', prNumber: 1, log: async () => {} };

test('interactive comment counters exclude malformed IDs, truncated and stale writes', async () => {
  for (const stdout of ['{"id":7', '{"id":7,"body":"other"}', '{"error":"denied","id":7}']) {
    const handler = createInteractiveHandler({ ...options, execFile: async () => ({ stdout }) });
    await handler.processEvent({ type: 'system', subtype: 'init', session_id: 'test', tools: [] });
    assert.equal(handler.getState().commentsFailed, 1);
    assert.equal(handler.getState().commentsPosted, 0);
  }
});
test('uncertain interactive edit does not publish a second result', async () => {
  const calls = [];
  const handler = createInteractiveHandler({
    ...options,
    execFile: async (_cmd, args, opts) => {
      calls.push(args[args.indexOf('-X') + 1]);
      return { stdout: JSON.stringify({ id: calls.length, body: JSON.parse(opts.input).body }) };
    },
  });
  await handler.processEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] } });
  await handler.processEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'done' }] } });
  assert.equal(handler.getState().editsFailed, 1);
  assert.deepEqual(calls, ['POST', 'PATCH']);
});
test('interactive adapter rejects overflows instead of parsing partial output', async () => {
  await assert.rejects(execFileAsync(process.execPath, ['-e', 'console.log("too long")'], { maxBuffer: 3 }), /exceed/i);
});
test('media lookup denial or malformed reply cannot authorize ref creation', async () => {
  for (const failure of [new Error('HTTP 403'), { stdout: '{}' }]) {
    let calls = 0;
    const uploader = createImageUploader({
      ...options,
      execFile: async () => {
        calls++;
        if (failure instanceof Error) throw failure;
        return failure;
      },
    });
    assert.equal(await uploader.uploadImage({ base64: 'YWJj' }), null);
    assert.equal(calls, 1);
  }
});
