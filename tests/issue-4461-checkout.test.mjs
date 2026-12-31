/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkoutProgress } from '../src/lib/cli/solve/checkout-progress.mjs';
import { formatSolveProgressStatus, reportSolveProgress, solveProgressLogLine } from '../src/lib/cli/solve/progress.mjs';
import { currentProgress } from '../src/lib/sessions/current-progress.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';

test('slow checkout survives a silent log and restart without an agent status', async () => {
  let now = Date.parse('2026-12-29T00:00:00Z');
  const events = [];
  const phase = checkoutProgress({ repository: 'group/sub/project', now: () => now, emit: event => events.push(event) });
  phase.begin(1);
  const info = { command: 'fix', logPath: 'fixture', chatId: 1, messageId: 2 };
  let text = solveProgressLogLine(events[0]);
  const edits = [];
  const tick = async sessionInfo =>
    reportSolveProgress({
      bot: { telegram: {} },
      sessionInfo,
      sessionName: 'job',
      now,
      readTail: async () => text,
      editMessage: async (...args) => {
        edits.push(args[4]);
        return true;
      },
    });
  await tick(info);
  assert.match(edits[0], /📥 Cloning repository.*group\/sub\/project.*#1.*0s/);
  now += 61000;
  text = '';
  const restored = JSON.parse(JSON.stringify(info));
  await tick(restored);
  await tick(restored);
  assert.equal(edits.length, 2);
  assert.match(currentProgress(restored).header, /61s.*No new progress/);
  phase.data('Receiving obj');
  phase.data('ects:  50% (10/20), 2.00 MiB | 1.00 MiB/s\rReceiving objects: 55% (11/20)\r');
  assert.equal(events.length, 2);
  assert.match(formatSolveProgressStatus(events[1], { now }), /50%.*10\/20.*1.00 MiB\/s/);
  text = solveProgressLogLine(events[1]);
  const evidence = summarizeTaskEvidence({ available: true, text }, {});
  assert.equal(evidence.checkout.phase, 'cloning');
  assert.equal(evidence.checkout.percent, 50);
  phase.retry('NETWORK', 2000);
  now += 2000;
  phase.begin(2);
  phase.verified();
  assert.deepEqual(
    events.slice(-3).map(e => e.phase),
    ['clone-retry', 'cloning', 'checkout']
  );
  assert.match(formatSolveProgressStatus(events.at(-1), { now }), /Clone time 63.0s/);
});
test('arbitrary Git text and remote credentials cannot enter phase output', () => {
  const events = [];
  const phase = checkoutProgress({ repository: 'https://secret@example.test/a/b', emit: e => events.push(e) });
  phase.begin(1);
  phase.data('remote: resolving secret url\rremote: Counting objects: 50% (1/2) secret\r');
  phase.failed('PERMISSION');
  assert.doesNotMatch(JSON.stringify(events), /secret/);
  assert.match(formatSolveProgressStatus(events.at(-1)), /PERMISSION/);
});

test('provider clones stream Git counters before verification and accept an empty remote', async t => {
  const { withTarget } = await import('../src/lib/git-hosting/context.mjs');
  const { cloneRepository } = await import('../src/lib/github/repositories/repository.mjs');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const root = await mkdtemp(join(tmpdir(), 'clone fixture '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, 'origin');
  const git = (...args) => promisify(execFile)('git', args, { cwd: remote });
  await promisify(execFile)('git', ['init', '--quiet', remote]);
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'no-global'), GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.' + pathToFileURL(remote).href + '.insteadOf', GIT_CONFIG_VALUE_0: '' };
  for (const key of Object.keys(env)) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    process.env[key] = env[key];
  }
  for (const [provider, owner] of [
    ['gitlab', 'group/sub'],
    ['bitbucket', 'workspace'],
  ]) {
    process.env.GIT_CONFIG_VALUE_0 = 'https://' + (provider === 'gitlab' ? 'gitlab.com' : 'bitbucket.org') + '/' + owner + '/repo.git';
    for (const empty of [true, false]) {
      if (empty && provider === 'bitbucket') continue;
      if (!empty) {
        await writeFile(join(remote, 'file'), provider);
        await git('add', 'file');
        await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'test');
      }
      const events = [];
      await withTarget({ provider, owner, repo: 'repo' }, () => cloneRepository(owner + '/repo', join(root, provider + ' destination ' + empty), {}, owner, 'repo', { progress: e => events.push(e), log: async () => {}, exit: (_, reason) => assert.fail(reason), networkRetryBudgetMs: 0 }));
      assert.equal(events[0].phase, 'cloning');
      assert.equal(events.at(-1).phase, 'checkout');
      if (!empty)
        assert.ok(
          events.some(event => event.step),
          JSON.stringify(events)
        );
    }
  }
});

test('cancelling a rate-limited checkout prevents another transfer', { timeout: 5000 }, async () => {
  const { ghWithRateLimitRetry } = await import('../src/lib/github/rate-limit.mjs');
  const events = [];
  const progress = checkoutProgress({ repository: 'one/two', emit: e => events.push(e) });
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    ghWithRateLimitRetry(
      () => {
        progress.begin(++calls);
        return { code: 1, stderr: 'HTTP 403: API rate limit exceeded\nretry-after: 80' };
      },
      {
        signal: controller.signal,
        log: async () => {},
        onRateLimitWait: ms => {
          progress.retry('RATE_LIMIT', ms);
          controller.abort();
        },
        afterRateLimitWait: assert.fail,
      }
    ),
    { name: 'AbortError' }
  );
  assert.equal(calls, 1);
  assert.equal(events.at(-1).phase, 'clone-retry');
  assert.equal(events.at(-1).reason, 'RATE_LIMIT');
});

test('clone EOF leaves destination verification and transfer retries to the checkout owner', async () => {
  const { cloneTransfer } = await import('../src/lib/github/repositories/clone-transfer.mjs');
  const messages = [];
  let calls = 0;
  const transfer = cloneTransfer({
    $: {
      raw: () => async () => {
        calls++;
        return { code: 1, stderr: 'Get https://api.github.com/repos/one/two: EOF' };
      },
    },
    progress: {},
    log: async text => messages.push(text),
  });
  // github-retry-ok: Exercise the production retry wrapper against a single synthetic EOF.
  assert.equal((await transfer.clone`gh repo clone ${'one/two'} ${'local'} -- --progress 2>&1`).code, 1);
  assert.equal(calls, 1);
  assert.doesNotMatch(messages.join('\n'), /uncertain response|possible write/);
});
