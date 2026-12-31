/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fs from 'node:fs';
import { createFormalAiAttributionSession } from '../src/lib/formal-ai/attribution.mjs';
import { parseFormalAiDurationMs } from '../src/lib/formal-ai/usage.mjs';
import { parseDraftSessionReceipt, DRAFT_SESSION_SCHEMA } from '../src/lib/formal-ai/draft-session.mjs';
import { normalizeFormalAiBaseUrl, validateFormalAiToolConnection } from '../src/lib/formal-ai/index.mjs';

test('malformed configuration and receipts never supply evidence by coercion', () => {
  assert.throws(
    () => normalizeFormalAiBaseUrl('private-canary'),
    error => !error.message.includes('private-canary')
  );
  for (const suffix of ['', 'h']) assert.equal(parseFormalAiDurationMs('9'.repeat(320) + suffix), null);
  for (const terminalState of [true, ['completed']]) assert.equal(parseDraftSessionReceipt(JSON.stringify({ schema: DRAFT_SESSION_SCHEMA, measured: true, noChanges: false, terminalState })), null);
});

test('an empty client version cannot prove a working installation', async () => {
  const result = await validateFormalAiToolConnection('qwen', {
    run: async (cmd, args) => {
      if (cmd === 'qwen') return { stdout: ' ' };
      if (args[0] === '--version') return { stdout: 'formal-ai 0.336.0' };
      return { stdout: JSON.stringify([{ id: 'qwen', default_protocol: 'openai', global_configs: [] }]) };
    },
  });
  assert.equal(result.valid, false);
  assert.match(result.error, /version/);
});

async function sessionFixture(t, overrides = {}) {
  const repositoryPath = await fs.promises.mkdtemp(join(tmpdir(), 'formal-proof-'));
  t.after(() => fs.promises.rm(repositoryPath, { recursive: true, force: true }));
  const git = async (...args) => (await promisify(execFile)('git', args, { cwd: repositoryPath })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.test');
  const warnings = [];
  const session = createFormalAiAttributionSession({
    repositoryPath,
    issueNumber: 4461,
    version: '0.336.0',
    model: 'formal-ai',
    log: async (text, opts) => {
      if (opts?.level === 'warning') warnings.push(text);
    },
    sanitize: async s => s,
    ...overrides,
  });
  assert.equal((await session.prepare()).enabled, true);
  await session.noteSessionId('session-test-4461');
  return { git, session, warnings };
}

test('commit listing failure remains unknown and cannot produce a no-commit conclusion', async t => {
  const { session, warnings } = await sessionFixture(t);
  const report = await session.finalize();
  assert.equal(report.complete, false);
  assert.equal(report.checked, null);
  assert.match(warnings.join(' '), /rev-list/);
});

test('an uncertain stream append disarms attribution without replaying the batch', async t => {
  let writes = 0;
  const { session, warnings } = await sessionFixture(t, {
    fsImpl: {
      ...fs,
      promises: {
        ...fs.promises,
        appendFile: async () => {
          writes++;
          throw Object.assign(new Error('full'), { code: 'ENOSPC' });
        },
      },
    },
  });
  await session.recordStreamEvent({ type: 'test' });
  const report = await session.finalize();
  assert.equal(report.enabled, false);
  assert.match(warnings.join(' '), /ENOSPC/);
  await session.flush();
  assert.equal(writes, 1);
});

test('backfill never reparents diverged work onto an unrelated upstream', async t => {
  const { git, session } = await sessionFixture(t);
  await git('commit', '-q', '--allow-empty', '-m', 'base');
  const other = await git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'elsewhere');
  await git('update-ref', 'refs/remotes/origin/main', other);
  await git('commit', '-q', '--allow-empty', '-m', 'work', '-m', 'Formal-AI-Session: session-test-4461');
  const before = await git('rev-parse', 'HEAD');
  await session.setPullRequestUrl('https://github.com/link-assistant/hive-mind/pull/4462');
  const result = await session.backfillPullRequestTrailer({ branchName: 'main' });
  assert.equal(result.rewritten, 0);
  assert.equal(await git('rev-parse', 'HEAD'), before);
});

test('stale tracking information cannot authorize rewriting a published commit', async t => {
  const { git, session } = await sessionFixture(t);
  await git('commit', '-q', '--allow-empty', '-m', 'base');
  await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  await git('commit', '-q', '--allow-empty', '-m', 'work', '-m', 'Formal-AI-Session: session-test-4461');
  const before = await git('rev-parse', 'HEAD');
  await git('remote', 'add', 'origin', '.');
  await session.setPullRequestUrl('https://github.com/link-assistant/hive-mind/pull/4462');
  const result = await session.backfillPullRequestTrailer({ branchName: 'main' });
  assert.equal(result.rewritten, 0);
  assert.equal(await git('rev-parse', 'HEAD'), before);
});
