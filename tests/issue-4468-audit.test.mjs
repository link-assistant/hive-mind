/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCiStopExtraSection } from '../src/lib/telegram/ci-stop-telegram.mjs';
import { formatQueueSessionFailure } from '../src/lib/telegram/solve/queue.helpers.mjs';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';
import { initI18n } from '../src/lib/i18n/i18n.mjs';
import { describeStopOutcome } from '../src/lib/sessions/stop-outcome.mjs';
import { detectRequiredCodexCapabilities } from '../src/lib/agents/codex/capability-preflight.mjs';
import { ensureConnectedPlaywrightMcpServer, ensureSolvePlaywrightMcpReady } from '../src/lib/playwright/mcp.mjs';
import { validateRuntimeModelName } from '../src/models/index.mjs';
import { reportRecoveryLifecycle, RECOVERY_HEARTBEAT_MS } from '../src/lib/sessions/recovery-lifecycle.mjs';
import { withEditReceipt } from './helpers/telegram-receipt.mjs';
import { monitorSessions, trackSession, resetSessionMonitorForTests, setSessionLogger } from '../src/lib/sessions/monitor/index.mjs';

test('legacy and explicit fork denials survive the launcher footer in manager, Telegram and queue', async () => {
  await initI18n();
  for (const suffix of ['', ' (HTTP 403: Empty repositories cannot be forked)']) {
    const text = '❌ Repository setup failed - empty repository' + suffix + '\nError (none)\n';
    const attempt = { exitCode: 1, status: 'executed' };
    const evidence = summarizeTaskEvidence({ available: true, text }, attempt);
    assert.equal(evidence.signature, 'repository-empty');
    let stopOutcome;
    const card = await buildCiStopExtraSection('fixture', { exitCode: 1, readFile: async () => text, onStop: value => (stopOutcome = value) });
    assert.match(card, /GitHub HTTP 403.*cannot be forked.*maintainer.*first commit/);
    assert.doesNotMatch(card, /auto-init/);
    assert.equal(describeStopOutcome(evidence.stopOutcome), card);
    assert.ok(formatQueueSessionFailure({ exitCode: 1, stopOutcome }).includes(card));
    assert.equal(await buildCiStopExtraSection('fixture', { exitCode: 0, readFile: async () => text }), '');
    assert.equal(await buildCiStopExtraSection('fixture', { exitCode: 1, readFile: async () => JSON.stringify({ text }) }), '');
  }
});

test('log timestamp selectors never request capabilities or pollute rejection diagnostics', () => {
  const lines = Array.from({ length: 14 }, (_, i) => '> [2027-01-01T12:34:' + String(i).padStart(2, '0') + '.000Z] [INFO] must invoke `bad:log`');
  const result = detectRequiredCodexCapabilities([...lines, '```log', 'must invoke `bad:quoted`', '```', 'Please invoke `real:check`'].join('\n'));
  assert.deepEqual(result.skills, ['real:check']);
  assert.deepEqual(result.rejected, []);
});

test('Codex MCP list exit 124 allows on-demand connection without registration or a false readiness claim', async () => {
  const messages = [];
  let added = 0;
  const checks = { codex: options => ensureConnectedPlaywrightMcpServer({ ...options, list: async () => ({ code: 124 }), hasPackage: async () => true, add: async () => added++ }) };
  const result = await ensureSolvePlaywrightMcpReady({ argv: { tool: 'codex' }, log: line => messages.push(line), checks });
  assert.equal(added, 0);
  assert.ok(result.ok);
  assert.match(messages.join('\n'), /installed, connection unverified/);
  assert.doesNotMatch(messages.join('\n'), /ready for Codex/);
});

test('a bundled mapping, unavailable hooks and telemetry incidents leave a successful wrapper successful', async () => {
  const result = await validateRuntimeModelName('gpt-5.4', 'codex', { availableModels: null, useRouter: false, configuredModel: null });
  assert.equal(result.source, 'bundled');
  assert.match(result.warning, /Live availability is unverified/);
  const text = [result.warning, 'Git hooks: No executable pre-commit hook in the active Git hooks directory.', 'Could not assign (no permission)', 'WARN codex_core::statsig failed to flush', 'WARN codex_core::analytics failed to flush', 'SECURITY WARNING: --attach-logs is ENABLED', "⚠️  Playwright MCP 'mcp list' probe was inconclusive (exit=124)", 'service_tier is deprecated', 'model_reasoning_summary is deprecated'].join('\n');
  const report = summarizeTaskEvidence({ available: true, text }, { exitCode: 0, status: 'executed' });
  assert.equal(report.signature, undefined);
  for (const key of ['catalogueFallbacks', 'hooksUnavailable', 'assignmentDenied', 'statsigWarnings', 'analyticsWarnings', 'attachmentPrivacyWarnings', 'browserProbeInconclusive']) assert.equal(report.providerEvidence[key], 1, key);
  assert.equal(report.providerEvidence.deprecatedSettings, 2);
});

test('60 heartbeats keep one comment and retry two resets on the same Telegram card', { timeout: 15000 }, async () => {
  let now = Date.parse('2027-01-01T12:33:51Z');
  const pr = 'https://github.com/example/example/pull/102';
  const sessionInfo = { startTime: now, messageId: 17, chatId: 12, killRecoveryResumed: true, killRecoveryAttempts: 1, sessionId: 'one', executionUuid: 'worker', resolvedPullRequestUrl: pr };
  const calls = [],
    edits = [],
    actions = [];
  const options = {
    recoveryNow: () => now,
    runCommand: async (_, args) => {
      calls.push(args.includes('PATCH') ? 'edit' : 'create');
      return { code: 0, stdout: pr + '#issuecomment-123' };
    },
  };
  let remote,
    unchanged = 0;
  const bot = {
    telegram: {
      editMessageText: withEditReceipt(async (chat, id, _, text) => {
        edits.push([chat, id]);
        if (edits.length <= 2) {
          remote = text;
          throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        }
        if (remote === text || (edits.length > 3 && edits.length <= 8)) {
          // Five further edits already applied by a concurrent delivery.
          remote = text;
          unchanged++;
          throw Object.assign(new Error('message is not modified'), { response: { error_code: 400, description: 'message is not modified' } });
        }
        remote = text;
      }),
    },
  };
  const report = extra => reportRecoveryLifecycle({ bot, sessionInfo, sessionName: 'one', options, logEvent: (_, event) => actions.push(...(event.githubActions || [])), ...extra });
  for (let i = 0; i < 60; i++) {
    if (i > 2) now += RECOVERY_HEARTBEAT_MS;
    await report();
    assert.equal(!!sessionInfo.recoveryLifecycle.pendingPhase, i < 2);
    sessionInfo.recoveryLifecycle = globalThis.structuredClone(sessionInfo.recoveryLifecycle);
  }
  assert.equal(edits.length, 60);
  assert.equal(unchanged, 6);
  assert.ok(edits.every(([chat, id]) => chat === 12 && id === 17));
  assert.deepEqual(calls, ['create']);
  assert.equal(actions.filter(action => action === 'unchanged').length, 59);
  await report({ running: false, exitCode: 0 });
  assert.deepEqual(calls, ['create', 'edit']);
  assert.equal(actions.at(-1), 'edited');
});

test('three six-minute exit gaps are visible before delivery and slow history releases the poll slots', { timeout: 15000 }, async t => {
  await initI18n();
  resetSessionMonitorForTests();
  t.after(() => resetSessionMonitorForTests());
  const now = Date.parse('2027-01-01T18:01:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const delays = [388800, 364900, 404800, 78400];
  const events = [],
    sent = [],
    histories = [];
  setSessionLogger({ event: (name, data) => events.push({ name, data }) });
  for (const [index] of delays.entries()) {
    const sessionId = 'task' + index;
    trackSession(sessionId, { sessionId, executionUuid: sessionId, tool: 'codex', isolationBackend: 'docker', launchAttempt: 1, chatId: 11, messageId: index + 1, startTime: new Date(now - 900000), command: 'solve', resolvedPullRequestUrl: 'https://github.com/example/repo/pull/2' });
  }
  const release = Promise.withResolvers();
  const options = {
    isolationRunner: { inspectDockerContainerState: async () => 'exited' },
    statusProvider: async name => ({ exists: true, uuid: name, status: 'executed', exitCode: 0, dockerState: 'exited', endTime: new Date(now - delays[Number(name.at(-1))]).toISOString() }),
    lookupLinkedPullRequest: async () => null,
    lookupPullRequestState: async () => null,
    prepareHistory: async ({ sessionInfo, onFinalizing }) => {
      histories.push([sessionInfo.sessionId, !!sessionInfo.completionNotifiedAt, !!onFinalizing]);
      await release.promise;
    },
  };
  const bot = {
    telegram: {
      deliverCompletion: async (sessionName, info) => {
        sent.push(sessionName);
        if (sent.length === 4) release.resolve();
        return { message_id: info.messageId };
      },
    },
  };
  const tick = monitorSessions(bot, false, options);
  t.after(() => release.resolve());
  await tick;
  assert.equal(sent.length, 4);
  assert.equal(histories.length, 4);
  assert.ok(histories.every(([, notified, canEdit]) => notified && !canEdit));
  const notifications = events.filter(e => e.name === 'session_completion_notified');
  assert.equal(notifications.length, 4);
  for (const { data } of notifications) {
    assert.equal(data.detectionDelayMs, delays[Number(data.sessionName.at(-1))]);
    for (const key of ['monitorQueueMs', 'probeMs', 'preparationMs', 'deliveryMs']) assert.equal(data[key], 0, key);
  }
  assert.equal(events.filter(e => e.name === 'session_cleanup_finished').length, 4);
});

import { forkWithInitialCommit, repositoryEmpty } from '../src/lib/github/repositories/empty-fork.mjs';
import { probeActionsAvailability } from '../src/lib/github/ci/actions-availability.mjs';
import { sweepMergedPullRequests } from '../src/lib/github/pulls/merged-pr-sweeper.mjs';
import { ghWithRateLimitRetry } from '../src/lib/github/rate-limit.mjs';
import { classifyGitHubCommand } from '../src/lib/github/operation-retry.mjs';

test('empty forks wait for a commit, ordinary permission denials and transient lookups stay distinct', async () => {
  const forbidden = { code: 1, stderr: 'gh: Forbidden (HTTP 403)' };
  const empty = { code: 1, stderr: 'gh: Empty repositories cannot be forked. (HTTP 403)' };
  const success = { code: 0, stdout: 'forked' };
  const unknown = repositoryEmpty({ code: 1, stderr: 'unexpected EOF' });
  assert.equal(unknown, null);
  assert.equal(repositoryEmpty({ code: 0, stdout: '{"isEmpty":true}', captureStatus: { stdout: 'truncated' } }), null);
  assert.equal(repositoryEmpty({ code: 0, stdout: '{"isEmpty":false}' }), false);
  const run = async (states, canWrite, ...responses) => {
    const calls = [];
    const { blocked, result } = await forkWithInitialCommit({
      inspect: async () => states.shift(),
      initialize: async () => {
        calls.push('permission');
        if (canWrite) calls.push('write');
        return canWrite;
      },
      fork: async () => {
        calls.push('fork');
        return responses.shift();
      },
    });
    return [blocked || result, calls];
  };
  assert.deepEqual(await run([true, true], false), ['repository_empty', ['permission']]);
  assert.deepEqual(await run([true], true, success), [success, ['permission', 'write', 'fork']]);
  assert.deepEqual(await run([unknown], false, forbidden), [forbidden, ['fork']]);
  assert.deepEqual(await run([unknown, unknown], false, empty), ['empty_fork_403', ['fork']]);
  assert.deepEqual(await run([unknown, true, true], false, empty), ['empty_fork_403', ['fork', 'permission']]);
  assert.deepEqual(await run([unknown, true, false], false, empty, success), [success, ['fork', 'permission', 'fork']]);
  assert.deepEqual(await run([false], false, success), [success, ['fork']]);
});

test('permission denied plus HTTP 200 and zero runs stays unknown across head changes', async () => {
  const cache = new Map();
  const probe = runs => probeActionsAvailability({ owner: 'o', repo: 'r', cache, runs, ghApi: async path => (path.endsWith('/permissions') ? { ok: false, status: 403 } : { ok: true, data: { private: false } }), fetchImpl: async url => ({ status: url.endsWith('/1') ? 404 : 200, text: async () => '<div data-tab-item="actions">' }) });
  assert.equal((await probe([{ status: 'queued', head_sha: 'a'.repeat(40), html_url: 'https://github.com/o/r/actions/runs/1' }])).state, 'disabled');
  const current = await probe([]);
  assert.equal(current.state, 'unknown');
  assert.match(current.evidence.join(' '), /403.*200/);
});

test('page one unexpected EOF retains the sweep cursor, retries the same query and restores coverage', { timeout: 10000 }, async () => {
  const state = { enabledAt: '2027-01-01T00:00:00Z', checked: {} };
  const queries = [];
  const run = async args =>
    ghWithRateLimitRetry(
      async () => {
        assert.ok(args.includes('page=1'));
        queries.push(args);
        if (queries.length <= 3) throw Object.assign(new Error('Command failed on search page 1'), { code: 1, stderr: 'gh: unexpected EOF\n' });
        return { code: 0, stdout: JSON.stringify({ incomplete_results: false, total_count: 0, items: [] }) };
      },
      { transientMaxAttempts: 2, transientDelay: 1, retryTruncatedReply: classifyGitHubCommand('gh', args)?.readOnly === true }
    );
  const sweep = hours => sweepMergedPullRequests({ state, scopes: ['repo:o/r'], now: Date.parse(state.enabledAt) + hours * 3600000, run });
  assert.match((await sweep(1)).errors[0].error, /Command failed/);
  assert.equal(queries.length, 2);
  assert.equal(Object.values(state.windows)[0].nextFrom, new Date(state.enabledAt).toISOString());
  assert.deepEqual((await sweep(26)).errors, []);
  assert.equal(queries.length, 4);
  for (const args of queries) assert.deepEqual(args, queries[0]);
  assert.ok(Date.parse(Object.values(state.windows)[0].verifiedThrough) > Date.parse(state.enabledAt) + 25 * 3600000);
});

test('a restart between delivery and history settlement resumes only maintenance', async t => {
  resetSessionMonitorForTests();
  t.after(() => resetSessionMonitorForTests());
  const calls = [];
  trackSession('delivered', { sessionId: 'delivered', executionUuid: 'attempt-one', tool: 'codex', isolationBackend: 'docker', command: 'solve', startTime: new Date(), completionNotifiedAt: new Date().toISOString(), completionExitCode: 0, completionStatus: 'executed', terminalObservation: { historyPending: true } });
  await monitorSessions({ telegram: { deliverCompletion: async () => calls.push('duplicate') } }, false, {
    isolationRunner: {},
    removeDockerContainer: async () => calls.push('remove'),
    prepareHistory: async ({ action }) => calls.push(['history', action.containerName, action.shouldRemove]),
  });
  assert.deepEqual(calls, [['history', 'delivered', false]]);
});
