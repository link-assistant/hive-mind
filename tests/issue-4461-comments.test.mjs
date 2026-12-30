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

test('a malformed successful comment page, missing identity or invalid date cannot confirm absence', async () => {
  const logs = [];
  const scan = async (items, { identity = 'me', reviews = [] } = {}) => {
    const $ = () => strings => {
      const cmd = strings.join('');
      if (cmd.includes('api user') || cmd.includes('graphql')) return { code: 0, stdout: identity };
      return { code: 0, stdout: JSON.stringify(cmd.includes('/reviews') ? reviews : cmd.includes('repos/') ? [] : items) };
    };
    return checkForAiCreatedComments({ $, sessionStartTime: new Date(0), owner: 'o', repo: 'r', prNumber: 1, env: {}, log: async line => logs.push(line) });
  };
  const comment = { id: 12, user: { login: 'me' }, body: 'private fixture', created_at: '2026-12-01T00:00:00Z' };
  assert.equal(await scan([]), false);
  for (const bad of [null, [comment], { message: 'private error' }, { ...comment, user: null }, { ...comment, created_at: 'invalid' }]) {
    assert.equal(await scan([bad]), null);
  }
  assert.equal(await scan([], { identity: 'null' }), null);
  assert.equal(await scan([], { identity: '{"message":"private"}' }), null);
  assert.equal(await scan([], { reviews: [{ ...comment, state: 'PENDING', submitted_at: null }] }), false);
  assert.equal(await scan([], { reviews: [{ ...comment, state: 'APPROVED' }] }), null);
  assert.equal(await scan([], { reviews: [{ ...comment, submitted_at: comment.created_at }] }), true);
  assert.doesNotMatch(logs.join(' '), /private/);
});
