/**
 * @hive-mind-test-suite default
 * Replay Claude Code's organization hold from issue #4286 without calling Anthropic.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replay, SESSION_ID } from '../experiments/issue-3759/replay.mjs';
import { detectSubscriptionError, formatSubscriptionErrorReport, formatSubscriptionErrorSummary, formatSubscriptionFailureActions, SUBSCRIPTION_BLOCKED_MARKER } from '../src/lib/limits/subscription-error.mjs';
import { formatSubscriptionBlockedSection, parseSubscriptionBlockFromLog } from '../src/lib/telegram/subscription-block-telegram.mjs';
import { buildExistingPullRequestFailureComment } from '../src/lib/cli/solve/pre-pr-failure-notifier.mjs';

const REFERENCE = 'TS-01a25ca9-8f78-7329-8ef3-dece5dc679b7';
const APPEAL_URL = 'https://console.anthropic.com/appeal';
const HOLD_TEXT = `API Error: 400 This organization has been disabled. An organization admin can appeal at ${APPEAL_URL} (Reference: ${REFERENCE})`;
const INIT = { type: 'system', subtype: 'init', session_id: SESSION_ID };
const HOLD_METADATA = { api_error_status: 400, api_error_code: 'organization_on_hold', api_error_type: 'invalid_request_error' };
const ASSISTANT = { type: 'assistant', session_id: SESSION_ID, is_api_error_message: true, error: 'unknown', message: { content: [{ type: 'text', text: HOLD_TEXT }] } };
const RESULT = { type: 'result', subtype: 'success', session_id: SESSION_ID, is_error: true, terminal_reason: 'api_error', result: HOLD_TEXT };
const failureComment = result =>
  buildExistingPullRequestFailureComment({
    owner: 'owner',
    repo: 'repo',
    prNumber: 219,
    reason: formatSubscriptionErrorSummary(result.subscriptionError),
    failureActionSection: formatSubscriptionFailureActions(result.subscriptionError, { resumableSessionId: result.resumableSessionId }),
  });

test('the structured hold on a synthetic assistant message reaches the final reports', { timeout: 15000 }, async () => {
  const { result, calls, logs } = await replay({ events: [INIT, { ...ASSISTANT, ...HOLD_METADATA }, RESULT] });
  assert.equal(result.success, false);
  assert.equal(result.limitReached, false);
  assert.equal(calls, 1);
  assert.equal(result.subscriptionError?.kind, 'organization_on_hold');
  assert.equal(result.resumableSessionId, null);
  assert.ok(logs.some(line => line.startsWith(SUBSCRIPTION_BLOCKED_MARKER)));
  assert.ok(logs.some(line => line.includes('code=organization_on_hold')));
  assert.ok(logs.every(line => !line.includes('code=unknown')));

  const report = formatSubscriptionErrorReport(result.subscriptionError, { sessionId: SESSION_ID }).join('\n');
  const telegram = formatSubscriptionBlockedSection(parseSubscriptionBlockFromLog(report));
  const comment = failureComment(result);
  for (const text of [comment, report, telegram]) {
    assert.match(text, /organization disabled/i);
    assert.match(text, /organization_on_hold/);
    assert.match(text, /invalid_request_error/);
    assert.match(text, /HTTP 400/);
    assert.match(text, /admin to appeal at https:\/\/console\.anthropic\.com\/appeal/);
    assert.match(text, /quote provider Reference ID TS-/);
    assert.match(text, /every run under this organization will fail/i);
    assert.doesNotMatch(text, /\[unknown\]|resume session|no work is lost|settings\/billing|renew|API-key billing|rerun with/i);
  }
  assert.ok(!comment.includes(SESSION_ID), 'an initialized ID does not prove a resumable session');
});

test('the structured hold wins over the generic legacy auth error, even without rendered text or a result', { timeout: 15000 }, async () => {
  const { result, calls } = await replay({ events: [INIT, { ...ASSISTANT, ...HOLD_METADATA, error: 'authentication_failed', message: { content: [] } }], exitCode: 0, newline: false });
  assert.equal(result.success, false);
  assert.equal(result.subscriptionError?.kind, 'organization_on_hold');
  assert.equal(result.subscriptionError?.verifiable, false);
  assert.equal(calls, 1);
});

test('the failure comment offers resume only with saved conversation history', { timeout: 15000 }, async () => {
  const apiError = JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { model: '<synthetic>', content: ASSISTANT.message.content } });
  const work = JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'I reproduced the issue.' }] } });
  const events = [INIT, { ...RESULT, ...HOLD_METADATA }];
  const failedBeforeWork = await replay({ events, transcript: [apiError] });
  assert.equal(failedBeforeWork.result.resumableSessionId, null);
  assert.doesNotMatch(failureComment(failedBeforeWork.result), /resume session/i);

  const failedAfterWork = await replay({ events, transcript: [work, apiError] });
  assert.equal(failedAfterWork.result.resumableSessionId, SESSION_ID);
  const comment = failureComment(failedAfterWork.result);
  assert.ok(comment.includes(`After access is restored, resume session \`${SESSION_ID}\``));
  assert.doesNotMatch(comment, /no work is lost/i);
});

test('only the terminal result may contain the structured hold', { timeout: 15000 }, async () => {
  const earlier = { ...ASSISTANT, message: { content: [{ type: 'text', text: 'Invalid API key' }] } };
  const { result, calls } = await replay({ events: [INIT, earlier, { ...RESULT, ...HOLD_METADATA }], newline: false });
  assert.equal(result.subscriptionError?.kind, 'organization_on_hold');
  assert.equal(result.subscriptionError?.code, 'organization_on_hold');
  assert.equal(result.subscriptionError?.apiErrorType, 'invalid_request_error');
  assert.equal(calls, 1);
});

test('a hold in the terminal transcript supersedes an ambiguous stream error', { timeout: 15000 }, async () => {
  const denied = { ...ASSISTANT, error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Failed to authenticate' }] } };
  const terminalEntry = JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: ASSISTANT.message, ...HOLD_METADATA });
  const { result, calls } = await replay({ events: [INIT, denied], transcript: [terminalEntry] });
  assert.equal(result.subscriptionError?.kind, 'organization_on_hold');
  assert.equal(result.subscriptionError?.referenceId, REFERENCE);
  assert.equal(calls, 1);
});

test('a terminal API error cannot be reported as a successful session', { timeout: 15000 }, async () => {
  const { result, calls } = await replay({ events: [INIT, { ...RESULT, ...HOLD_METADATA, is_error: undefined }], exitCode: 0 });
  assert.equal(result.success, false);
  assert.equal(result.subscriptionError?.kind, 'organization_on_hold');
  assert.equal(calls, 1);
});

test('a stream error after a structured hold does not override the provider diagnosis or trigger a retry', { timeout: 15000 }, async () => {
  const { result, calls, logs } = await replay({ events: [INIT, { ...ASSISTANT, ...HOLD_METADATA }], streamError: 'Request timed out' });
  assert.equal(result.success, false);
  assert.equal(result.subscriptionError?.kind, 'organization_on_hold');
  assert.equal(result.resumableSessionId, null);
  assert.equal(calls, 1);
  assert.ok(logs.some(line => line.startsWith(SUBSCRIPTION_BLOCKED_MARKER)));
});

test('a successful result supersedes a temporary access denial in the same stream', { timeout: 15000 }, async () => {
  const denied = { ...ASSISTANT, error: 'invalid_api_key', message: { content: [{ type: 'text', text: 'Invalid API key' }] } };
  const success = { type: 'result', subtype: 'success', session_id: SESSION_ID, result: `Verified the wording “${HOLD_TEXT}” in a fixture.` };
  const { result, logs } = await replay({ events: [INIT, denied, success], exitCode: 0 });
  assert.equal(result.success, true);
  assert.ok(
    logs.every(line => !line.startsWith(SUBSCRIPTION_BLOCKED_MARKER)),
    'a recovered error must not stop the hive'
  );
});

test('the exact provider wording identifies a hold without structured fields', () => {
  const info = detectSubscriptionError({ tool: 'claude', message: HOLD_TEXT, errorCode: 'unknown' });
  assert.equal(info?.kind, 'organization_on_hold');
  assert.equal(info?.code, null);
  const steps = info.guidance.join('\n');
  assert.equal(info.guidance[0], `Ask an organization admin to appeal at ${APPEAL_URL} and quote provider Reference ID ${REFERENCE}.`);
  assert.ok(steps.includes(REFERENCE));
  assert.match(steps, /admin/i);
  assert.match(steps, /every run/i);
  assert.match(steps, /switching models or tools/i);
  assert.doesNotMatch(steps, /billing|renew|api.key|no work is lost/i);
  assert.equal(detectSubscriptionError({ tool: 'codex', message: HOLD_TEXT }), null);
  assert.equal(detectSubscriptionError({ tool: 'codex', apiErrorCode: 'organization_on_hold' }), null);
});

test('the OAuth subscription restriction retains the billing and API-key options', () => {
  const info = detectSubscriptionError({ tool: 'claude', errorCode: 'oauth_org_not_allowed' });
  assert.equal(info?.kind, 'org_subscription_disabled');
  assert.deepEqual(info.guidance, ['Check whether the subscription ended after cancellation or a failed renewal; reactivate it if needed.', 'Billing page: https://claude.ai/settings/billing', 'Ask the organization/workspace admin to renew or enable subscription access to this tool.', 'Or switch this run to API-key billing instead of the subscription.']);
});

test('ambiguous wording presents a candidate cause and preserves the provider metadata', () => {
  const info = detectSubscriptionError({ tool: 'claude', message: 'Access error. Check whether your subscription has expired.', errorCode: 'unknown', apiErrorCode: 'unrecognized_code', apiErrorType: 'invalid_request_error' });
  const summary = formatSubscriptionErrorSummary(info);
  assert.match(summary, /possible/i);
  assert.match(summary, /unrecognized_code/);
  assert.match(summary, /invalid_request_error/);
  assert.match(info.guidance.join('\n'), /confirm|verify/i);
});

test('provider policy denials point to the administrator and describe the actual restriction', () => {
  for (const input of [
    { tool: 'codex', apiErrorCode: 'disabled_by_admin' },
    { tool: 'claude', message: 'Your organization has disabled API key authentication · Contact your admin' },
  ]) {
    const info = detectSubscriptionError(input);
    assert.match(info.label, /admin|API key authentication/i);
    assert.match(info.guidance.join('\n'), /admin/i);
    assert.doesNotMatch(info.guidance.join('\n'), /renew|appeal|switch.*API.key/i);
  }
});

test('permission_error does not imply a particular HTTP status or billing cause', () => {
  const info = detectSubscriptionError({ tool: 'claude', apiErrorType: 'permission_error', apiErrorStatus: 400 });
  const report = formatSubscriptionErrorReport(info).join('\n');
  assert.match(report, /permission_error/);
  assert.match(report, /HTTP status: 400/);
  assert.doesNotMatch(report, /403|billing page|no reset time/i);
  const telegram = formatSubscriptionBlockedSection(parseSubscriptionBlockFromLog(report));
  assert.doesNotMatch(telegram, /403|no reset time|not a usage limit/i);
});

test('billing and retry guidance distinguish specific provider evidence from candidate causes', () => {
  const balance = detectSubscriptionError({ tool: 'claude', apiErrorCode: 'credit_balance_low' });
  assert.match(balance.reason, /credit balance/i);
  assert.doesNotMatch(balance.reason, /expired|cancelled/i);
  assert.doesNotMatch(balance.guidance.join('\n'), /renew/i);
  const unclear = detectSubscriptionError({ tool: 'claude', errorCode: 'authentication_failed', message: 'Check whether your subscription has expired.' });
  assert.equal(unclear.verifiable, true);
  assert.equal(unclear.uncertain, true);
  assert.equal(detectSubscriptionError({ tool: 'claude', message: 'Your subscription has not expired.' }), null);
});

test('an unserializable diagnostic cannot invent a hold or suppress a structured error code', () => {
  const circular = Object.create(null);
  circular.self = circular;
  for (const message of [circular, { toJSON: () => undefined }]) {
    assert.equal(detectSubscriptionError({ message }), null);
    assert.equal(detectSubscriptionError({ message, apiErrorCode: 'authentication_failed' })?.apiErrorCode, 'authentication_failed');
  }
});
