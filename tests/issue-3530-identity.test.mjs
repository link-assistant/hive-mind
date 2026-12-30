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

import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { solveLockDirectory } from '../src/recovery/ownership.mjs';
import { claimClaudeId, recordAgentId, linkAgentId } from '../src/recovery/identity.mjs';
import { startClaudeNativeCommand } from '../src/lib/agents/claude/runtime/command-builder.mjs';

async function fixture(t) {
  const homeDir = await mkdtemp(join(tmpdir(), 'identity-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return { homeDir, env: { HIVE_MIND_PARENT_SESSION_ID: sessionId, HIVE_MIND_SOLVE_LOCKS: solveLockDirectory(homeDir) } };
}
test('only the initial Claude process can claim an isolated UUID, including after a restart', async t => {
  const { env } = await fixture(t);
  assert.equal(await claimClaudeId({ resume: previous, env }), null);
  assert.equal(await claimClaudeId({ env: { ...env, HIVE_MIND_KILL_RECOVERY: '1' } }), null);
  const claims = await Promise.all([claimClaudeId({ env }), claimClaudeId({ env })]);
  assert.deepEqual(claims.filter(Boolean), [sessionId]);
  assert.equal(await claimClaudeId({ env }), null);
  for (const streamingInput of [true, false]) {
    const run = resume =>
      startClaudeNativeCommand({
        $:
          () =>
          (parts, ...values) =>
            parts
              .flatMap((part, i) => [part, values[i]])
              .flat()
              .join(' '),
        initialSessionId: sessionId,
        command: 'claude',
        streamingInput,
        resume,
      });
    assert.match(run(null), new RegExp('--session-id ' + sessionId));
    assert.doesNotMatch(run(previous), /--session-id/);
    assert.ok(run(previous).includes(previous));
  }
});
test('link a native Codex thread only to its verified launcher execution, retrying a lost receipt', async t => {
  const { env, homeDir } = await fixture(t);
  const info = { executionUuid: sessionId, sessionId };
  const calls = [];
  const options = {
    homeDir,
    renameAgent: async (...args) => {
      calls.push(args);
      if (calls.length === 1) throw new Error('lost reply');
      return true;
    },
  };
  await recordAgentId('--bad', { env });
  await linkAgentId(info, sessionId, options);
  await recordAgentId(previous, { env });
  await linkAgentId(info, previous, options);
  await linkAgentId({ ...info, sessionId: previous }, sessionId, options);
  assert.deepEqual(calls, []);
  for (let i = 0; i < 3; i++) await linkAgentId(info, sessionId, options);
  assert.deepEqual(calls, [
    [sessionId, previous],
    [sessionId, previous],
  ]);
});
