/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkForAiCreatedComments } from '../src/lib/github/solve/session-comments.mjs';
import { postTrackedComment, WORKING_SESSION_SUMMARY_AUTOMATION_MARKER } from '../src/lib/github/comments/tool-comments.mjs';

test('an incomplete conversation never proves absence and a recovered read finds human replies', async () => {
  const logs = [];
  const bot = { id: 1, user: { login: 'me' }, created_at: '2026-01-01', body: '<!-- hive-mind:session-kill-notice -->' };
  const ok = items => ({ code: 0, stdout: JSON.stringify(items) });
  const scan = async responses => {
    const $ = () => strings => {
      const cmd = strings.join('');
      if (cmd.includes('api user')) return { code: 0, stdout: 'me' };
      if (!cmd.includes('repos/') && cmd.includes('--paginate')) return responses.shift();
      return ok([]);
    };
    return checkForAiCreatedComments({ $, sessionStartTime: new Date(0), owner: 'o', repo: 'r', prNumber: 1, issueNumber: 2, log: async line => logs.push(line) });
  };
  assert.equal(await scan([{ code: 1, stderr: 'private HTTP 403', stdout: '[]' }]), null);
  assert.equal(await scan([ok([])]), false);
  assert.equal(await scan([ok([bot])]), false);
  assert.equal(await scan([{ code: 1, stderr: 'private HTTP 502' }, ok([bot, { ...bot, id: 2, body: 'reply' }])]), true);
  assert.doesNotMatch(logs.join(' '), /private/);
});

test('a lost summary acknowledgement verifies the exact posted ID without a second mutation', async () => {
  let writes = 0;
  const body = WORKING_SESSION_SUMMARY_AUTOMATION_MARKER + '\n## Working session summary\nsynthetic';
  const $ = opts => strings => {
    if (opts.stdin) {
      writes++;
      throw new Error('ECONNRESET');
    }
    assert.match(strings.join(''), /--paginate/);
    return {
      code: 0,
      stdout: JSON.stringify([
        { id: 12, body: 'different' },
        { id: 13, body },
      ]),
    };
  };
  assert.deepEqual(await postTrackedComment({ $, owner: 'o', repo: 'r', targetNumber: 1, body }), { ok: true, commentId: '13' });
  assert.equal(writes, 1);
});
