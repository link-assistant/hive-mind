// @hive-mind-test-suite default,pr-essential
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cloneRepository, classifyCloneError } from '../src/lib/github/repositories/repository.mjs';
import { retryGitHubOperationSync } from '../src/lib/github/operation-retry-sync.mjs';
import { retryGitHubOperation } from '../src/lib/github/operation-retry.mjs';
import { buildPrePullRequestFailureComment, buildExistingPullRequestFailureComment } from '../src/lib/cli/solve/pre-pr-failure-notifier.mjs';
import { classifyTaskFailure } from '../src/lib/cli/tasks/failure-signature.mjs';
import { retryNetwork } from '../src/lib/network/retry.mjs';
import { commitUncommittedChangesOnCriticalError, describePreservedWork } from '../src/lib/git/critical-error-commit.mjs';

const tls = 'gnutls_handshake() failed: The TLS connection was non-properly terminated.';
const eof = 'fatal: early EOF';
const index = 'fatal: invalid index-pack output';
const quiet = () => {};
const failed = stderr => ({ code: 128, stderr, stdout: '' });
const git = (cwd, ...args) => promisify(execFile)('git', args, { cwd, timeout: 5000 });
async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'network-4419-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'target');
  await mkdir(dir);
  return dir;
}

test('late network recovery works for clone, Git fetch and HTTP reads', async t => {
  const dir = await workspace(t);
  const logs = [];
  let calls = 0;
  const events = [];
  const clone = async () => {
    assert.equal(events.at(-1).phase, 'cloning');
    assert.deepEqual(await readdir(dir), []);
    if (++calls < 5) return failed([eof, tls, index, 'fatal: fetch-pack: invalid index-pack output'][calls - 1]);
    await git(dir, 'init', '-q');
    await git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'test');
    return { code: 0 };
  };
  await cloneRepository('a/b', dir, { verbose: true }, 'a', 'b', { clone, progress: event => events.push(event), log: line => logs.push(line), sleep: quiet, exit: () => assert.fail('stopped early') });
  assert.equal(calls, 5);
  assert.deepEqual(
    events.map(e => e.phase),
    [...Array(4).fill(['cloning', 'clone-retry']).flat(), 'cloning', 'checkout']
  );
  assert.match(logs.join('\n'), /budget/i);
  for (const stderr of [tls, eof, index, 'GnuTLS recv error (-110): The TLS connection was non-properly terminated.']) {
    assert.equal(classifyCloneError(stderr).type, 'NETWORK');
    for (const run of [retryGitHubOperation, retryGitHubOperationSync]) {
      calls = 0;
      const delays = [];
      assert.equal((await run(() => (++calls < 12 ? failed(stderr) : { code: 0 }), { noun: 'git', label: 'git fetch', log: quiet, sleep: ms => delays.push(ms) })).code, 0);
      assert.deepEqual(delays.slice(0, 3), [2000, 4000, 8000]);
      assert.equal(Math.max(...delays), 300000);
    }
  }
  calls = 0;
  assert.equal(
    await retryNetwork(
      () => {
        if (++calls < 7) throw new Error('ECONNRESET');
        return 'ok';
      },
      { sleepImpl: quiet }
    ),
    'ok'
  );
});

test('24h is a time budget including transfer time, with bounded sleeps and explicit limits', async () => {
  const hour = 3600000;
  for (const [options, expected] of [
    [{}, 4],
    [{ networkRetryBudgetMs: 9 * hour }, 2],
    [{ networkRetryBudgetMs: 0 }, 1],
    [{ maxAttempts: 2 }, 2],
  ]) {
    let calls = 0;
    let now = 0;
    const failure = failed(eof);
    const result = await retryGitHubOperation(
      () => {
        calls++;
        now += 6 * hour;
        return failure;
      },
      {
        noun: 'git',
        now: () => now,
        log: quiet,
        sleep: ms => {
          now += ms;
        },
        ...options,
      }
    );
    assert.equal(result, failure);
    assert.equal(calls, expected);
  }
  for (const stderr of ['fatal: unable to access repository: HTTP 403', 'fatal: unable to access repository: SSL certificate problem', 'fatal: no space left on device\nfatal: fetch-pack: invalid index-pack output']) {
    let calls = 0;
    await retryGitHubOperation(
      () => {
        calls++;
        return failed(stderr);
      },
      { noun: 'git', sleep: quiet, log: quiet }
    );
    assert.equal(calls, 1);
  }
});

test('failed attempts survive, with safe diagnostics in issue, PR and manager reports', async t => {
  const dir = await workspace(t);
  const logs = [];
  const secret = 'ghp_' + 'a'.repeat(36);
  let reason;
  let calls = 0;
  const clone = async () => {
    assert.deepEqual(await readdir(dir), []);
    await writeFile(join(dir, 'work'), String(++calls));
    return { code: 1, stdout: calls === 1 ? 'Cloning into target...\n' + eof + '\nfatal: fetch-pack: invalid index-pack output' : '', stderr: tls + ' ' + secret };
  };
  await cloneRepository('a/b', dir, {}, 'a', 'b', {
    clone,
    log: line => logs.push(line),
    sleep: quiet,
    networkRetryBudgetMs: 5000,
    exit: (code, message) => {
      assert.equal(code, 1);
      reason = message;
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(await readdir(dir), []);
  const parent = join(dir, '..');
  const saved = (await readdir(parent)).filter(name => name !== 'target');
  assert.equal(saved.length, 2);
  const contents = [];
  for (const name of saved) {
    const location = join(parent, name, 'checkout');
    assert.ok(logs.join('\n').includes(location));
    contents.push(await readFile(join(location, 'work'), 'utf8'));
  }
  assert.deepEqual(contents.sort(), ['1', '2']);
  for (const build of [buildPrePullRequestFailureComment, buildExistingPullRequestFailureComment]) {
    const body = build({ owner: 'a', repo: 'b', prNumber: 2, issueNumber: 1, reason, logAttachmentAttempted: true });
    for (const pattern of [/early EOF/, /invalid index-pack output/, /gnutls_handshake/, /network/i, /partial/i]) assert.match(body, pattern);
    assert.doesNotMatch(body, /delete|rename|archive/i);
    assert.ok(!body.includes(secret));
  }
  assert.equal(classifyTaskFailure({ exitCode: 1 }, '❌ ' + reason), 'repository-tls');
});

test('an empty target nested in another worktree is neither a checkout nor a recovery source', async t => {
  const dir = await workspace(t);
  const parent = join(dir, '..');
  await git(parent, 'init', '-q');
  await git(parent, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base');
  await writeFile(join(parent, 'work'), 'parent edits');
  let reason;
  await cloneRepository('a/b', dir, {}, 'a', 'b', {
    clone: () => ({ code: 0 }),
    exit: (_, message) => {
      reason = message;
    },
    log: quiet,
    sleep: quiet,
    networkRetryBudgetMs: 0,
  });
  assert.match(reason, /incomplete clone/i);
  const { $ } = await import('command-stream');
  const result = await commitUncommittedChangesOnCriticalError({ tempDir: dir, branchName: 'pr', $, log: quiet });
  assert.match(describePreservedWork(result), /unavailable|incomplete/i);
  assert.doesNotMatch(describePreservedWork(result), /no uncommitted changes/i);
  const { prepareRecoveryWorkspace } = await import('../src/recovery/workspace.mjs');
  await assert.rejects(prepareRecoveryWorkspace(dir), /incomplete clone/i);
  assert.equal((await git(parent, 'for-each-ref', 'refs/hive-mind/recovery')).stdout, '');
  assert.equal(await readFile(join(parent, 'work'), 'utf8'), 'parent edits');
});

test('unborn working directories require a confirmed empty remote before initialization', async t => {
  const { verifyExistingCheckout } = await import('../src/lib/github/repositories/repo-setup.mjs');
  const { $ } = await import('command-stream');
  const dir = await workspace(t);
  const remote = join(dir, '..', 'origin');
  await git(dir, 'init', '-q');
  await writeFile(join(dir, 'work'), 'keep me');
  await git(dir, 'init', '-q', remote);
  await git(dir, 'remote', 'add', 'origin', remote);
  assert.equal(await verifyExistingCheckout(dir, $), false, 'a confirmed empty remote can be initialized but has nothing to resume');
  await git(remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'test');
  await assert.rejects(verifyExistingCheckout(dir, $), /incomplete clone/i);
  const result = await commitUncommittedChangesOnCriticalError({ tempDir: dir, branchName: 'pr', $, log: quiet });
  assert.equal(result.unavailable, true);
  assert.equal(await readFile(join(dir, 'work'), 'utf8'), 'keep me');
  assert.equal((await git(dir, 'status', '--porcelain')).stdout.trim(), '?? work');
  await git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base');
  assert.equal(await verifyExistingCheckout(dir, $), true, 'a checkout with history can be resumed');
});

test('the exhausted fetch reason survives log upload and fallback notifications', async () => {
  const { checkSetupFetch, RepositorySetupError } = await import('../src/lib/runtime/errors/repository-setup-failure.mjs');
  const { notifyIssueAboutPrePullRequestFailure } = await import('../src/lib/cli/solve/pre-pr-failure-notifier.mjs');
  checkSetupFetch(failed("fatal: couldn't find remote ref main"), 'origin');
  for (const [stderr, signature] of [
    [tls, 'repository-tls'],
    [eof, 'repository-early-eof'],
    [index, 'repository-invalid-index-pack'],
  ]) {
    let reason;
    assert.throws(
      () => checkSetupFetch(failed(stderr), 'upstream'),
      error => {
        reason = error.message;
        return error instanceof RepositorySetupError;
      }
    );
    assert.equal(classifyTaskFailure({ exitCode: 1 }, '[2026-12-20T18:35:29.000Z] [ERROR] ❌ ' + reason), signature);
    for (const prNumber of [null, 2]) {
      let fallback;
      let upload;
      await notifyIssueAboutPrePullRequestFailure({
        code: 1,
        reason,
        globalState: { owner: 'a', repo: 'b', issueNumber: 1, prNumber },
        shouldAttachLogs: true,
        getLogFile: () => '/fake',
        sanitizeLogContent: value => value,
        attachLogToGitHub: args => {
          upload = args;
          return false;
        },
        postComment: args => {
          fallback = args.body;
          return 100;
        },
      });
      assert.ok(upload.errorMessage.includes(stderr));
      assert.ok(fallback.includes(stderr));
      assert.match(fallback, /git fetch upstream/);
      assert.match(upload.failureActionSection, /proxy/);
    }
  }
});

test('a missing destination after a false success is retried and an occupied target stays untouched', async t => {
  const dir = await workspace(t);
  let calls = 0;
  let reason;
  const options = {
    clone: async () => {
      calls++;
      await rm(dir, { recursive: true });
      return { code: 0 };
    },
    log: quiet,
    sleep: quiet,
    networkRetryBudgetMs: 3000,
    exit: (_, message) => {
      reason = message;
    },
  };
  await cloneRepository('a/b', dir, {}, 'a', 'b', options);
  assert.equal(calls, 2);
  assert.match(reason, /incomplete clone/i);
  await writeFile(join(dir, 'work'), 'keep me');
  await assert.rejects(cloneRepository('a/b', dir, {}, 'a', 'b', options), /non-empty directory/);
  assert.equal(calls, 2);
  assert.equal(await readFile(join(dir, 'work'), 'utf8'), 'keep me');
});

test('the real command tag retries a failed gh clone before accepting a local Git checkout', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const bin = join(dir, '..', 'bin');
  const remote = join(dir, '..', 'origin');
  await mkdir(bin);
  await git(dir, 'init', '-q', remote);
  await git(remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'local remote');
  // github-retry-ok: a fake gh simulates the first interrupted transfer.
  // network-retry-ok: this only copies the local test repository.
  await writeFile(
    join(bin, 'gh'),
    `#!/bin/sh
set -eu
[ "$1 $2" = "repo clone" ] || exit 2
if [ ! -f "$0.tried" ]; then
  touch "$0.tried"
  echo partial > "$4/interrupted"
  echo 'fatal: early EOF' >&2
  exit 128
fi
exec git clone -q "$3" "$4"
`,
    { mode: 0o700 }
  );
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  process.env.PATH = bin + ':' + path;
  const delays = [];
  const logs = [];
  await cloneRepository(remote, dir, {}, 'a', 'b', { sleep: ms => delays.push(ms), log: line => logs.push(line), exit: (_, reason) => assert.fail(reason), networkRetryBudgetMs: 5000 });
  assert.deepEqual(delays, [2000]);
  assert.doesNotMatch(logs.join('\n'), /giving up/);
  assert.equal((await git(dir, 'rev-parse', 'HEAD')).stdout, (await git(remote, 'rev-parse', 'HEAD')).stdout);
  const partial = (await readdir(join(dir, '..'))).find(name => name.startsWith('target.partial-'));
  assert.equal(await readFile(join(dir, '..', partial, 'checkout', 'interrupted'), 'utf8'), 'partial\n');
});
