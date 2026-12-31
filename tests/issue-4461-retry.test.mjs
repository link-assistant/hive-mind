/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { networkFailure } from '../src/lib/network/policy.mjs';
import { retryFloor, retryNetwork } from '../src/lib/network/retry.mjs';
import { parseResetTime, formatResetTimeWithRelative } from '../src/lib/limits/usage-limit.mjs';

test('wall clock quota resets survive DST, folds, gaps and replay', () => {
  for (const [anchor, time, expected] of [
    ['2026-03-07T19:00', '9:00 AM', '2026-03-08T13:00'],
    ['2026-10-31T19:00', '9:00 AM', '2026-11-01T14:00'],
    ['2026-11-01T05:31', '1:30 AM', '2026-11-01T06:30'],
    ['2026-11-01T04:31', '1:30 AM', '2026-11-01T05:30'],
    ['2026-03-08T05:30', '2:30 AM', '2026-03-09T06:30'],
    ['2026-03-08T02:30', '12:00 AM', '2026-03-08T05:00'],
    ['2026-03-08T02:30', '2026-03-08T08:00:00Z', '2026-03-08T08:00'],
  ]) {
    const args = [time, 'America/New_York', Date.parse(anchor + 'Z')];
    assert.equal(parseResetTime(...args).valueOf(), Date.parse(expected + 'Z'));
    const h = Number(expected.slice(-5, -3));
    assert.ok(formatResetTimeWithRelative(...args).includes((h % 12 || 12) + expected.slice(-3) + (h < 12 ? ' AM UTC' : ' PM UTC')));
  }
});

test('primary and secondary limits respect server time, unlike permanent refusal and ambiguous writes', async () => {
  const secondary = { status: 403, headers: { 'ReTrY-AfTeR': '30' }, data: { message: 'You have exceeded a secondary rate limit.' } };
  const nested = new Error('request failed', { cause: { response: secondary } });
  assert.equal(networkFailure(nested).code, 'throttled');
  assert.equal(retryFloor(nested), 30000);
  assert.equal(retryFloor({ stderr: 'gh: You have exceeded a secondary rate limit. (HTTP 403)' }), 60000);
  assert.equal(networkFailure({ status: 403, message: 'Forbidden' }).code, 'permission');
  assert.equal(retryFloor({ response: { status: 403, headers: { Date: 'Thu, 01 Jan 1970 00:01:00 GMT', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '105' } } }, 123456), 45000);
  const delays = [];
  const replies = [secondary, { status: 200 }];
  assert.equal((await retryNetwork(async () => replies.shift(), { sleepImpl: ms => delays.push(ms) })).status, 200);
  assert.deepEqual(delays, [30000]);
  assert.equal((await retryNetwork(async () => secondary, { readOnly: false, sleepImpl: assert.fail })).status, 403);
});
