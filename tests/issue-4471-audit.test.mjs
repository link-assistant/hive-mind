/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findMergePrerequisiteDeclarations } from '../src/lib/github/merge/merge-prerequisites.mjs';
import { buildAutoMergeBlockedComment, describeStopReason } from '../src/lib/automation/automation-stop-reporting.mjs';
import { buildCiStopExtraSection } from '../src/lib/telegram/ci-stop-telegram.mjs';
import { formatSessionCompletionMessage } from '../src/lib/logging/work-session-formatting.mjs';
import { resolveStaleExecutingState } from '../src/lib/sessions/monitor/stale-executing.mjs';
import { checkoutProgress } from '../src/lib/cli/solve/checkout-progress.mjs';
import { formatSolveProgressStatus } from '../src/lib/cli/solve/progress.mjs';

const url = 'https://github.com/link-foundation/gh-manager';
const head = '7819ff9309a9dfdb9bad05c92a403f160c066620';
test('gh-manager #104 at 7819ff9 has no ordering declaration until one is explicitly added', () => {
  const body = readFileSync(new URL('./fixtures/issue-4471/gh-manager-104.txt', import.meta.url), 'utf8');
  const parse = text => findMergePrerequisiteDeclarations(text, { owner: 'link-foundation', repo: 'gh-manager', selfNumbers: [104, 103] });
  assert.match(body, /A label click depends on/);
  assert.deepEqual(parse(body), []);
  const matches = parse(body + '\n\nDepends on #101');
  assert.equal(matches.length, 1);
  assert.equal(Number(matches[0].references[0].number), 101);
});
test('GitHub and Telegram distinguish wrapper exit, checked work, unresolved prerequisite and inconclusive checks', async () => {
  for (const reason of ['merge_prerequisite', 'merge_prerequisite_unverified']) {
    const unknown = reason.endsWith('unverified');
    const description = describeStopReason(reason);
    assert.equal(description.known, true);
    const body = buildAutoMergeBlockedComment({ blockers: [{ reason, message: description.title }], issueNumber: 103, prNumber: 104 });
    assert.match(body, /#103/);
    assert.match(body, /#104/);
    assert.match(body, /retry/i);
    const info = { url, command: 'solve', resolvedPullRequestUrl: url + '/pull/104', resolvedIssueUrl: url + '/issues/103', infoBlock: 'Repository: ' + url };
    const event = { phase: 'finished', decision: 'incomplete', mergeStop: reason, verificationInconclusive: unknown };
    const readFile = async () => ['[HIVE-MIND PREREQUISITE] pull request description #101 open', '[HIVE-MIND PREREQUISITE] secret #202 open', '[HIVE-MIND SOLVE] ' + JSON.stringify(event)].join('\n');
    const section = await buildCiStopExtraSection('log', { exitCode: 1, readFile, decision: { decision: 'stopped', checkedHeadSha: head, reason }, onStop: outcome => (info.stopOutcome = outcome) });
    const text = formatSessionCompletionMessage({ sessionName: 'task', sessionInfo: info, exitCode: 1, extraSections: [section] });
    for (const part of ['issues/103', 'pull/104', 'wrapper exit 1', 'retry', unknown ? 'inconclusive' : '#101 open', unknown ? 'unverified' : '7819ff9']) assert.ok(text.toLowerCase().includes(part), text);
    assert.doesNotMatch(text, /secret|202 open|Work session failed/);
  }
});
test('confirmed running clears an early absence before a later genuine disappearance', async () => {
  const info = { isolationBackend: 'docker', startTime: new Date(Date.now() - 600000), dockerBackendGoneFirstSeenAt: new Date(Date.now() - 250000).toISOString() };
  let saves = 0;
  const poll = dockerState => resolveStaleExecutingState('task', info, { dockerState }, { backendAlive: async () => false, persistSnapshot: () => saves++ });
  assert.equal(await poll('running'), null);
  assert.equal(info.dockerBackendGoneFirstSeenAt, undefined);
  assert.equal(await poll(), null);
  assert.equal(saves, 2);
  info.dockerBackendGoneFirstSeenAt = new Date(Date.now() - 250000).toISOString();
  assert.equal((await poll()).reason, 'backend-gone');
});
test('interrupted clone retains last counters and retry deadline until the next transfer', () => {
  const events = [];
  const progress = checkoutProgress({ repository: 'link-assistant/hive-mind', now: () => 1000, remaining: () => 30000, emit: event => events.push(event) });
  progress.begin(1);
  progress.data('Receiving objects:  10% (10/100), 2.00 MiB | 1.00 MiB/s\r');
  progress.retry('NETWORK', 2000);
  const card = () => formatSolveProgressStatus(events.at(-1), { now: 2000 });
  assert.match(card(), /#1.*2.00 MiB.*1s.*1970-01-01T00:00:31/);
  progress.begin(2);
  assert.match(card(), /#2/);
  assert.doesNotMatch(card(), /MiB/);
});

test('silent Git transfers show only new pack growth and retain the deadline after a pause', async t => {
  const { packBytes } = await import('../src/lib/github/repositories/clone-transfer.mjs');
  const { checkoutProgress, checkoutStatus } = await import('../src/lib/cli/solve/checkout-progress.mjs');
  const fs = await import('node:fs/promises');
  const { join } = await import('node:path');
  const root = await fs.mkdtemp(join((await import('node:os')).tmpdir(), 'pack-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const dir = join(root, '.git', 'objects', 'pack');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, 'tmp_pack_ABC12'), 'abc');
  await fs.symlink('/dev/null', join(dir, 'tmp_pack_link'));
  let now = 0;
  const events = [],
    progress = checkoutProgress({ repository: 'test/repo', now: () => now, remaining: () => 600000 - now, emit: event => events.push(event) });
  progress.begin(2);
  progress.pack(await packBytes(root));
  now += 120000;
  progress.pack(await packBytes(root));
  assert.equal(events.length, 2);
  assert.match(
    checkoutStatus(events.at(-1), now, x => x),
    /Pack 3 bytes.*120s.*silent/
  );
  await fs.appendFile(join(dir, 'tmp_pack_ABC12'), 'def');
  progress.pack(await packBytes(root));
  progress.retry('NETWORK', 2000);
  assert.match(
    checkoutStatus(events.at(-1), now, x => x),
    /#2.*Pack 6 bytes.*last_transfer 0s.*Retry deadline/
  );
  progress.begin(3);
  assert.equal(events.at(-1).packBytes, undefined);
});

import { cloneRetryWindow } from '../src/lib/github/repositories/clone-transfer.mjs';
test('charge active transfer and backoff, exclude a verified long freeze and still respect the task deadline', async t => {
  const original = process.env.HIVE_MIND_DEADLINE_AT_MS;
  t.after(() => {
    if (original === undefined) delete process.env.HIVE_MIND_DEADLINE_AT_MS;
    else process.env.HIVE_MIND_DEADLINE_AT_MS = original;
  });
  for (const mode of ['freeze', 'missing', 'rollback', 'deadline']) {
    let now = 1000,
      frozen = 200000;
    const options = { now: () => now, networkRetryBudgetMs: 15000, readFrozen: async () => 'frozen_usec ' + frozen + '\n' };
    if (mode === 'deadline') process.env.HIVE_MIND_DEADLINE_AT_MS = '90000';
    else delete process.env.HIVE_MIND_DEADLINE_AT_MS;
    const window = await cloneRetryWindow(options);
    now += 3603000;
    frozen = mode === 'rollback' ? 100 : mode === 'missing' ? undefined : frozen + 3600000000;
    await window.sample();
    if (mode !== 'freeze') {
      assert.equal(window.next(2), null);
      continue;
    }
    assert.equal(window.remaining(), 12000);
    assert.equal(window.next(2), 4000);
    now += 4000;
    await window.sample();
    assert.equal(window.remaining(), 8000);
    now += 8001;
    await window.sample();
    assert.equal(window.next(3), null);
  }
});
