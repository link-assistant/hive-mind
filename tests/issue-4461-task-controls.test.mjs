/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readConfirmationLine, isConfirmationYes } from '../src/lib/cli/tasks/confirmation.mjs';
import { parseSubSessionSize, resolveSubSessionSize } from '../src/lib/cli/tasks/sub-session-size.mjs';
import { pickTaskImageLanguage, isLanguageSupportedByTaskImage, listTaskImageLanguages } from '../src/lib/cli/tasks/image-languages.mjs';
import { buildStartAgentArgs, resolveStartAgentCommand } from '../src/lib/cli/tasks/agent-command.mjs';
import { TASK_TOOL_CHOICES } from '../src/lib/cli/tasks/config.mjs';

test('confirmation never joins separate lines into permission or accepts a non-string', () => {
  for (const value of ['y\nes', 'ye\rs', ['yes'], 'yes\u0003']) assert.equal(isConfirmationYes(value), false);
  assert.equal(isConfirmationYes(' YES\r\n'), true);
});
test('an empty confirmation stream settles without approval and releases its listeners', { timeout: 3000 }, async () => {
  const input = new PassThrough();
  const result = readConfirmationLine({ input, output: new PassThrough() });
  input.end();
  assert.equal(isConfirmationYes(await result), false);
  assert.equal(input.listenerCount('data'), 0);
});
test('explicit session sizes cannot overflow or round down to an unintended default', () => {
  for (const raw of ['0.1', '9007199254740992', '9'.repeat(305) + 'm']) assert.throws(() => parseSubSessionSize(raw), /sub-session-size/);
  assert.equal(parseSubSessionSize('0').kind, 'default');
  assert.equal(parseSubSessionSize('0.5k').tokens, 500);
});
test('unknown context capacity stays unknown and warns without leaking the underlying exception', async () => {
  for (const fetchModelInfo of [
    async () => ({ limit: { context: -5 } }),
    async () => {
      throw new Error('private-canary');
    },
  ]) {
    const warnings = [];
    const result = await resolveSubSessionSize({ rawValue: '25%', tool: 'claude', modelId: 'model[1m]', fetchModelInfo, log: line => warnings.push(line) });
    assert.equal(result.contextWindowTokens, null);
    assert.equal(result.parsed.percent, 25);
    assert.match(warnings.join(' '), /context/i);
    assert.doesNotMatch(warnings.join(' '), /private-canary/);
  }
});
test('invalid draws cannot select a missing task image toolchain', () => {
  for (const n of [NaN, -1, 0, 0.5, 1, Infinity]) assert.ok(isLanguageSupportedByTaskImage(pickTaskImageLanguage({ random: () => n })));
  assert.equal(isLanguageSupportedByTaskImage('scala'), false);
  assert.equal(new Set(listTaskImageLanguages()).size, listTaskImageLanguages().length);
});
test('the bundled planner takes precedence and each start-agent invocation is read-only', async () => {
  const path = await resolveStartAgentCommand({ runCommand: () => assert.fail('unexpected fallback') });
  assert.match(path, /start-agent\.mjs$/);
  for (const tool of TASK_TOOL_CHOICES.filter(t => t !== 'antigravity')) {
    const args = buildStartAgentArgs({ tool, workingDirectory: '.', prompt: 'do it', systemPrompt: 'plan', model: 'default', isolation: 'none' });
    assert.equal(args[1], tool);
    assert.ok(args.includes('--read-only'));
    assert.ok(!args.includes('--screen-name'));
  }
});

test('confirmation accepts a complete answer and rejects a broken input', async () => {
  for (const expected of [true, false]) {
    const input = new PassThrough();
    const result = readConfirmationLine({ input, output: new PassThrough() });
    if (expected) input.end('yes\n');
    else input.destroy(new Error('lost input'));
    assert.equal(isConfirmationYes(await result), expected);
  }
});

test('planner lookup rejects directories and interrupted probes before execution', async t => {
  const { promises: fs } = await import('node:fs');
  const access = fs.access;
  t.mock.method(fs, 'access', async path => {
    if (path === process.execPath || path === process.cwd()) return access(path);
    throw new Error('no bundled binary');
  });
  const lookup = (stdout, signal) => resolveStartAgentCommand({ runCommand: async () => ({ code: 0, signal, stdout }) });
  assert.equal(await lookup(process.cwd()), null);
  assert.equal(await lookup(process.execPath, 'SIGTERM'), null);
  assert.equal(await lookup(process.execPath), process.execPath);
});

import { refreshTaskImage, readTaskImageDigest, resetTaskImageRefreshCache, TASK_IMAGE_PULL_POLICY_ENV } from '../src/lib/cli/tasks/image-refresh.mjs';

const image = 'org/task:latest';
const digest = 'sha256:' + 'b'.repeat(64);
const localId = 'sha256:' + 'a'.repeat(64);
const inspected = { code: 0, stdout: localId + '\tother/task@' + localId + ',docker.io/org/task@' + digest + '\n' };

test('image provenance rejects interrupted or ambiguous inspections and selects only matching registry digests', async () => {
  const read = (result, reference = image) => readTaskImageDigest({ image: reference, run: async () => result });
  assert.deepEqual(await read(inspected), { digest, source: 'repository' });
  for (const result of [
    { ...inspected, signal: 'SIGTERM' },
    { ...inspected, stdout: inspected.stdout.repeat(2) },
  ])
    assert.equal((await read(result)).digest, null);
  assert.deepEqual(await read(inspected, 'registry.example:443/org/task'), { digest: localId, source: 'image-id' });
  const many = { ...inspected, stdout: localId + '\torg/task@' + localId + ',org/task@' + digest };
  assert.equal((await read(many)).source, 'image-id');
  assert.equal((await read(many, 'org/task@' + digest)).digest, digest);
});

test('a signalled or denied pull cannot suppress a later refresh or expose credentials', async () => {
  resetTaskImageRefreshCache();
  const log = [];
  let pulls = 0;
  const run = async ([command]) => {
    if (command !== 'pull') return inspected;
    pulls++;
    if (pulls === 1) return { code: 0, signal: 'SIGTERM' };
    if (pulls === 2) throw new Error('unauthorized Authorization: Bearer private-canary-token');
    return { code: 0 };
  };
  const refresh = () => refreshTaskImage({ image, env: {}, run, log: line => log.push(line) });
  const interrupted = await refresh();
  assert.equal(interrupted.pulled, false);
  assert.match(interrupted.error, /SIGTERM/);
  const denied = await refresh();
  assert.match(denied.error, /unauthorized/);
  assert.doesNotMatch([denied.error, ...log].join(' '), /private-canary/);
  assert.equal((await refresh()).pulled, true);
  await refresh();
  assert.equal(pulls, 3);
});

test('cached provenance tracks local retags, deploy expectations and policy changes', async () => {
  resetTaskImageRefreshCache();
  let current = inspected;
  let pulls = 0;
  const run = async ([command]) => {
    if (command !== 'pull') return current;
    pulls++;
    return { code: 0 };
  };
  const refresh = env => refreshTaskImage({ image, env, run });
  await refresh({});
  current = { code: 0, stdout: digest + '\t' };
  assert.equal((await refresh({ [TASK_IMAGE_PULL_POLICY_ENV]: 'never' })).digest, digest);
  const mismatch = await refresh({ HIVE_MIND_DOCKER_ISOLATION_IMAGE: image, HIVE_MIND_DOCKER_ISOLATION_IMAGE_ID: localId });
  assert.match(mismatch.error, /deploy/);
  assert.equal(pulls, 2);
  current = { code: 1, stderr: 'access denied' };
  const unknown = await refresh({});
  assert.match(unknown.error, /denied/);
  assert.equal(unknown.digest, null);
});

test('a warm version tag replaced locally reports the new worker and warns once without pulling', async () => {
  resetTaskImageRefreshCache();
  let id = localId;
  const run = async ([command]) => {
    assert.equal(command, 'image');
    return { code: 0, stdout: id + '\t' };
  };
  const refresh = () => refreshTaskImage({ image: 'org/task:2.63.3', env: {}, run });
  assert.equal((await refresh()).digest, localId);
  id = digest;
  const next = await refresh();
  assert.equal(next.digest, digest);
  assert.match(next.warning, /replaced.*configuration.*restart/);
  assert.ok(next.warning.includes(localId) && next.warning.includes(digest));
  assert.ok(!(await refresh()).warning);
});
