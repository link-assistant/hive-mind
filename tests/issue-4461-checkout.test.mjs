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
