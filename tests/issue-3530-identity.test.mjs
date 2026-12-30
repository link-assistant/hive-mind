/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildStartCommandArgs } from '../src/lib/docker/isolation/index.mjs';
import { formatSessionCompletionMessage, formatExecutingWorkSessionMessage } from '../src/lib/logging/work-session-formatting.mjs';

const sessionId = 'c33ee381-7113-4c12-ad33-82b3409209f0';
const previous = '85671f31-4459-422e-8fef-04ee03fd3aa0';

test('a fresh recovery joins the previous log and uses its own unique UUID in both namespaces', async () => {
  for (const backend of ['screen', 'docker']) {
    const args = await buildStartCommandArgs('solve', [], { backend, tool: 'codex', homeDir: '/home/box', env: {}, existsSync: () => true, sessionId, startVersion: '0.38.0', previousExecutionUuid: previous });
    assert.deepEqual(args.slice(args.indexOf('--session-id'), args.indexOf('--')), ['--session-id', sessionId, '--continues', previous, '--detached', '--session', sessionId]);
    assert.ok(!args.includes('--append-attempt'));
  }
});

test('old launchers and non-UUID names cannot overwrite an existing record', async () => {
  for (const options of [{ sessionId, startVersion: '0.37.9' }, { sessionId }, { sessionId: 'not-uuid', startVersion: '1.2.1' }]) {
    const args = await buildStartCommandArgs('solve', [], { backend: 'screen', ...options, previousExecutionUuid: previous });
    assert.ok(!args.includes('--session-id') && !args.includes('--continues'));
  }
});

test('a shared UUID is displayed once, without the superseded aliases', () => {
  const sessionInfo = { executionUuid: sessionId, rootSessionName: previous, previousExecutionUuids: [previous] };
  for (const message of [formatExecutingWorkSessionMessage({ sessionName: sessionId, executionUuid: sessionId }), formatSessionCompletionMessage({ sessionName: sessionId, sessionInfo, exitCode: 0, observedEndTime: new Date() })]) {
    assert.equal(message.split(sessionId).length, 2, message);
    assert.ok(!message.includes(previous), message);
  }
});
