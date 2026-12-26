// @hive-mind-test-suite default
import test from 'node:test';
import assert from 'node:assert/strict';
import { currentProgress } from '../src/lib/sessions/current-progress.mjs';
import { collectExecutingItems, formatQueueToolSection } from '../src/lib/telegram/solve/queue.helpers.mjs';
test('nested wait survives a pending edit and remains separate from executing capacity', () => {
  const info = { fixProgress: { event: { phase: 'solving', at: '2026-01-01' } }, solveProgress: { event: { phase: 'uploading-log', at: '2026-01-02' }, pending: { phase: 'verifying', at: '2026-01-03' } } };
  const progress = currentProgress(JSON.parse(JSON.stringify(info)));
  assert.equal(progress.phase, 'verifying');
  const executing = collectExecutingItems({ sessionItems: [{ sessionName: 'c', url: 'https://github.com/a/b', progress }], tool: 'claude' });
  const text = formatQueueToolSection({ tool: 'claude', executing, pendingItems: [], completed: [], failed: [], labels: { processing: 'Executing', waiting: 'Waiting' } });
  assert.match(text, /Waiting/);
  assert.doesNotMatch(text, /Executing/);
  assert.equal(currentProgress({ ...info, completionStatus: 'failed' }).phase, 'failed');
});
