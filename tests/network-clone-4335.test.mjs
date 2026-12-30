// @hive-mind-test-suite default,pr-essential
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyCloneError, cloneRepository } from '../src/lib/github/repositories/repository.mjs';

const eof = 'Post "https://api.github.com/graphql": EOF';
const git = 'error: RPC failed; curl 56 GnuTLS recv error\nfetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output';

test('clone uses shared network vocabulary without overriding permanent diagnoses', () => {
  for (const text of [eof, 'error connecting to api.github.com', 'Failed to connect to api.github.com port 443', 'EOF', 'net/http: TLS handshake timeout', 'Could not resolve host: github.com', 'connect ECONNREFUSED', 'host not found', 'unexpected end of JSON input', git]) {
    const result = classifyCloneError(text);
    assert.equal(result.type, 'NETWORK', text);
    assert.equal(result.retryable, true);
  }
  for (const [message, type] of [
    ['HTTP 403', 'PERMISSION'],
    ['repository not found', 'NOT_FOUND'],
    ['No space left on device', 'ENOSPC'],
  ]) {
    const result = classifyCloneError(`fatal: unable to access repository: ${message}\n${eof}`);
    assert.equal(result.type, type);
    assert.equal(result.retryable, false);
  }
  for (const text of ['HTTP 403: API rate limit exceeded', 'HTTP 429']) assert.equal(classifyCloneError(text).type, 'RATE_LIMIT');
  assert.equal(classifyCloneError('a file named EOF.txt').type, 'UNKNOWN');
});

test('exhausted clone keeps git transfer details even when only the last API error survives', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clone-4335-'));
  const dir = join(root, 'repo');
  t.after(() => rm(root, { recursive: true, force: true }));
  const logs = [];
  let calls = 0;
  const clone = async () => {
    assert.deepEqual(await readdir(dir), []);
    await writeFile(join(dir, 'partial'), '');
    calls++;
    return { code: 1, stdout: Buffer.from(calls === 1 ? git : ''), stderr: Buffer.from(eof) };
  };
  const exit = code => {
    throw new Error(`exit ${code}`);
  };
  await assert.rejects(cloneRepository('owner/repo', dir, {}, 'owner', 'repo', { clone, log: line => logs.push(line), exit, networkRetryBudgetMs: 7000, sleep: async () => {} }), /exit 1/);
  assert.equal(calls, 3);
  assert.deepEqual(await readdir(dir), []);
  const report = logs.join('\n');
  assert.match(report, /Error type: Network connectivity issue/);
  const details = report.split('Error details:')[1];
  for (const line of [...git.split('\n'), eof]) assert.ok(details.includes(line), line);
  assert.match(details, /VPN/);
  assert.doesNotMatch(details, /gh auth login/);
});

test('a rejected transfer is retried and a subsequent permission failure stops the loop', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'clone-4335-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logs = [];
  let calls = 0;
  const token = 'ghp_' + 'X'.repeat(36);
  const clone = async () => {
    if (++calls === 1) throw Object.assign(new Error(eof), { stdout: git });
    return { code: 1, stderr: `HTTP 403: permission denied for ${token}` };
  };
  await cloneRepository('owner/repo', dir, {}, 'owner', 'repo', { clone, log: line => logs.push(line), exit: code => assert.equal(code, 1), sleep: async () => {} });
  assert.equal(calls, 2);
  const report = logs.join('\n');
  assert.match(report, /Authentication or permission error/);
  assert.match(report, /fatal: early EOF/);
  assert.ok(!report.includes(token));
});

test('shared readers recover from EOF without replaying uncertain writes', async () => {
  const { retryNetwork } = await import('../src/lib/network/retry.mjs');
  const { classifyRetryableError } = await import('../src/lib/agents/tools/runtime/retry.mjs');
  const { commandOutput } = await import('../src/lib/runtime/errors/transient-errors.mjs');
  assert.equal(classifyRetryableError(eof).isRetryable, true);
  assert.equal(commandOutput({ stdout: git + '\n' + eof, stderr: eof }), git + '\n' + eof);
  assert.equal(commandOutput({ stdout: git, stderr: eof }), git + '\n' + eof);
  for (const readOnly of [true, false]) {
    let calls = 0;
    const run = retryNetwork(
      async () => {
        if (++calls === 1) throw new Error(eof);
        return 'ok';
      },
      { readOnly, sleepImpl: async () => {} }
    );
    if (readOnly) assert.equal(await run, 'ok');
    else await assert.rejects(run, /EOF/);
    assert.equal(calls, readOnly ? 2 : 1);
  }
});

test('fresh clones retry resolved and thrown failures only in an empty destination', async t => {
  const { retryFreshClone } = await import('../src/lib/git/fresh-clone.mjs');
  const root = await mkdtemp(join(tmpdir(), 'fresh-4335-'));
  const dir = join(root, 'repo');
  t.after(() => rm(root, { recursive: true, force: true }));
  let attempts = 0;
  const run = async () => {
    assert.deepEqual(await readdir(dir), []);
    await writeFile(join(dir, 'checkout'), '');
    if (++attempts === 1) return { code: 128, stdout: git, stderr: eof };
    if (attempts === 2) throw new Error(eof);
    return { code: 0 };
  };
  assert.equal((await retryFreshClone(dir, run, { sleep: async () => {}, log: () => {} })).code, 0);
  assert.equal(attempts, 3);
  await assert.rejects(retryFreshClone(dir, run), /non-empty/);
  await assert.rejects(cloneRepository('owner/repo', dir, {}, 'owner', 'repo', { clone: run }), /non-empty/);
  assert.deepEqual(await readdir(dir), ['checkout']);
});

test('a verified checkout preserves the initial transfer diagnosis after a GitHub API connection failure', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = await mkdtemp(join(tmpdir(), 'recovered-'));
  const dir = join(root, 'repo');
  t.after(() => rm(root, { recursive: true, force: true }));
  let attempt = 0;
  const logs = [];
  const clone = async () => {
    if (++attempt === 1) return { code: 1, stderr: git };
    if (attempt === 2) return { code: 1, stderr: 'error connecting to api.github.com' };
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/example/test.git']);
    return { code: 0, stdout: 'warning: You appear to have cloned an empty repository.' };
  };
  await cloneRepository('example/test', dir, { verbose: true }, 'example', 'test', { clone, log: line => logs.push(line), sleep: async () => {} });
  const recovered = logs.filter(line => line.includes('[clone] recovered'));
  assert.equal(recovered.length, 1);
  assert.match(recovered[0], /NETWORK[\s\S]*early EOF/);
  assert.ok(logs.some(line => line.includes('attempt=2 type=NETWORK')));
});
