/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describeTransientError, isTransientNetworkError } from '../src/lib/runtime/errors/transient-errors.mjs';
import { markMonitoringStarted, monitoringFollowsSession, NOW_WORKING_SESSION_IS_ENDED_MARKER } from '../src/lib/github/comments/tool-comments.mjs';
import { getLastSolveProgress, solveProgressLogLine } from '../src/lib/cli/solve/progress.mjs';
import { buildCiStopExtraSection } from '../src/lib/telegram/ci-stop-telegram.mjs';
import { formatSessionCompletionMessage } from '../src/lib/logging/work-session-formatting.mjs';
import { finalizeSolveProcess } from '../src/lib/cli/solve/finalize.mjs';
import { attachFinalLogIfMissing, attachLogAfterAutoMergeBlocked } from '../src/lib/logging/attach-logs-guarantee.mjs';
import { runWatchWithProgress } from '../src/lib/cli/solve/watch-progress.mjs';
import { wrapRunnerWithTransientRetry } from '../src/lib/github/operation-retry.mjs';
import { retryLimits } from '../src/lib/config/config.mjs';

test('Go EOF is transient, ordinary API denials are terminal and git retains its transport category', () => {
  for (const error of ['EOF', 'Get "https://api.github.com/user": EOF', 'Post "https://api.github.com/graphql": EOF', 'unexpected EOF', '403 denied', '404 not found']) {
    assert.equal(isTransientNetworkError(error), error.endsWith('EOF'));
    assert.equal(describeTransientError(error).transient, error.endsWith('EOF'));
  }
  assert.equal(describeTransientError('gnutls_handshake() failed').category, 'git-transport');
});

const noop = () => {};

test('comment, review, checks and GraphQL reads recover from EOF without replaying mutations', async () => {
  for (const [args, read] of [
    [['api', 'repos/o/r/issues/154/comments', '--paginate'], true],
    [['api', 'repos/o/r/pulls/154/reviews', '--paginate'], true],
    [['pr', 'checks', '154'], true],
    [['api', 'graphql', '-f', 'query=query { viewer { login } }'], true],
    [['api', 'graphql', '-f', 'query=mutation { example }'], false],
    [['api', 'repos/o/r/issues/154/comments', '--input', '-'], false],
  ]) {
    let calls = 0;
    const run = wrapRunnerWithTransientRetry(async () => (++calls === 1 ? { code: 1, stderr: 'Post "https://api.github.com/graphql": EOF' } : { code: 0 }), { sleep: noop, log: noop });
    assert.equal((await run('gh', args)).code, read ? 0 : 1);
    assert.equal(calls, read ? 2 : 1);
  }
});
const finish = async (autoMergeResult, verificationError) => {
  let exitCode;
  await finalizeSolveProcess({ argv: { autoMerge: true }, autoMergeResult, verificationError, getLogFile: noop, log: noop, closeSentry: noop, logActiveHandles: noop, cleanupTempDirectory: noop, formalAiIdleDuties: noop, safeExit: code => (exitCode = code) });
  assert.equal(exitCode, 1);
  const section = await buildCiStopExtraSection('session.log', { readFile: async () => solveProgressLogLine(getLastSolveProgress()) });
  return formatSessionCompletionMessage({ sessionName: 'solve', sessionInfo: { command: 'solve' }, exitCode, extraSections: [section] });
};

test('PR #154: retry verification and permissions, report a lost notice and attach one terminal log', async t => {
  const { runAutoMergePreflight } = await import('../src/lib/github/merge/auto-merge-preflight.mjs');
  const { checkMergePermissions } = await import('../src/lib/github/merge/merge.mjs');
  const { verifyResults } = await import('../src/lib/github/solve/results.mjs');
  const { attachLogToGitHub } = await import('../src/lib/github/index.mjs');
  const { setLogFile, log } = await import('../src/lib.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'eof-'));
  const file = name => join(dir, name);
  const read = name => readFileSync(file(name), 'utf8');
  const oldPath = process.env.PATH;
  const oldLimits = { ...retryLimits };
  t.after(() => {
    process.env.PATH = oldPath;
    Object.assign(retryLimits, oldLimits);
    setLogFile(null);
    rmSync(dir, { recursive: true, force: true });
  });
  retryLimits.maxGitHubTransientRetries = 2;
  retryLimits.initialGitHubTransientDelayMs = 1;
  setLogFile(file('session.log'));
  writeFileSync(
    file('gh'),
    `#!/bin/sh
cd "${dir}" || exit 1
echo "$*" >> calls
case "$*" in
  *" -X POST "*) tee -a posts > latest; if test -f accept; then sed 's@^{@{"id":154,@' latest; exit 0; fi; if test -f stale; then echo '{"id":154,"body":"old"}'; exit 0; fi; echo 'Post "https://api.github.com/comments": EOF' >&2; exit 1 ;;
  *"comments"*" --paginate --slurp") echo '[[]]' ;;
  "api user "*|"api repos/o/r --jq .permissions")
    if test -f permissions; then cat permissions; exit 0; fi
    echo "Get \\"https://api.github.com/$2\\": EOF" >&2
    if test -f recover; then echo '{"push":true}' > permissions; fi
    exit 1 ;;
  "pr view "*) echo '{"baseRefName":"other","headRefName":"feature","state":"OPEN"}' ;;
  *) echo '[]' ;;
esac
`,
    { mode: 0o755 }
  );
  process.env.PATH = `${dir}:${oldPath}`;
  const argv = { autoMerge: true };
  const params = { owner: 'o', repo: 'r', prNumber: 154, argv };
  const verify = await verifyResults('o', 'r', 'feature', 153, 154, '', new Date(), argv, true, false, null, null, null, null, null, false, 'new', null, null, null, {});
  assert.equal(verify.verificationInconclusive, true);
  assert.match(verify.verificationError, /EOF/);
  assert.equal(read('calls').match(/^api user /gm)?.length, 2);
  markMonitoringStarted();
  const { stop, result } = await runAutoMergePreflight(params);
  assert.equal(stop, true);
  assert.equal(monitoringFollowsSession(argv), false);
  assert.equal(result.reason, 'permission_check_unavailable');
  assert.match(result.notice.error, /EOF/);
  assert.equal(read('calls').match(/\.permissions/g)?.length, 2);
  assert.equal(read('calls').match(/ -X POST /g)?.length, 1);
  assert.match(read('posts'), /temporarily unavailable.*EOF/);
  assert.match(read('session.log'), /Could not post.*#154.*EOF/);
  assert.doesNotMatch(read('session.log') + read('posts'), /Insufficient permissions|Permission level:.*unknown|lacks write access|Posted/);
  const bodies = [];
  const $ = options => async () => {
    if (options.stdin) bodies.push(JSON.parse(options.stdin).body);
    return { code: 0, stdout: JSON.stringify({ id: 42, body: options.stdin && JSON.parse(options.stdin).body }) };
  };
  const upload = { ...params, shouldAttachLogs: true, log, getLogFile: () => file('session.log'), sanitizeLogContent: text => text, $, attachLogToGitHub: options => attachLogToGitHub({ ...options, recordResources: noop }) };
  assert.equal(await attachLogAfterAutoMergeBlocked({ ...upload, autoMergeResult: result }), true);
  await attachFinalLogIfMissing(upload);
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].includes(NOW_WORKING_SESSION_IS_ENDED_MARKER));
  assert.match(bodies[0], /Auto-merge stopped.*temporarily unavailable/);
  assert.doesNotMatch(bodies[0], /Monitoring of this pull request continues/);
  let uncertainPosts = 0;
  let readbacks = 0;
  const uncertain = {
    ...upload,
    prNumber: 155,
    $:
      () =>
      async (strings, ...values) => {
        if (values.includes('POST')) uncertainPosts++;
        if (strings.join('').includes('--paginate')) readbacks++;
        return { code: 1, stderr: 'EOF' };
      },
  };
  global.logAttachedToGitHub = false;
  assert.equal(await attachLogAfterAutoMergeBlocked({ ...uncertain, autoMergeResult: result }), false);
  assert.equal(await attachFinalLogIfMissing(uncertain), false);
  assert.equal(uncertainPosts, 1);
  assert.ok(readbacks >= 1 && readbacks <= 3);
  const message = await finish(result, verify.verificationError);
  assert.match(message, /Auto-merge stopped.*permission check unavailable/);
  assert.match(message, /verification was inconclusive/);
  assert.match(message, /comment could not be confirmed/);
  assert.doesNotMatch(message, /finished successfully/);
  assert.match(await finish({ success: false, reason: 'insufficient_permissions' }), /insufficient permissions/);

  for (const [overrides, reason] of [
    [{ prNumber: null }, 'missing_pull_request'],
    [{ argv: { autoMerge: true, fork: true } }, 'fork_no_write_access'],
    [{ argv: { autoMerge: true, baseBranch: 'main' } }, 'base_branch_guard_failed'],
  ]) {
    markMonitoringStarted();
    assert.equal((await runAutoMergePreflight({ ...params, ...overrides })).result.reason, reason);
    assert.equal(monitoringFollowsSession(argv), false);
  }
  writeFileSync(file('stale'), '');
  const stale = await runAutoMergePreflight({ ...params, argv: { autoMerge: true, fork: true } });
  assert.equal(stale.result.notice.posted, false);
  assert.match(stale.result.notice.error, /receipt/);
  writeFileSync(file('accept'), '');
  const { attemptAutoMerge } = await import('../src/lib/github/merge/auto-merge-attempt.mjs');
  const oneShot = await attemptAutoMerge(params);
  assert.equal(oneShot.reason, 'permission_check_unavailable');
  assert.equal(oneShot.notice.posted, true);
  assert.match(read('session.log'), /Posted stop reason to #154/);
  writeFileSync(file('recover'), '');
  assert.equal((await runAutoMergePreflight(params)).stop, false);
  assert.equal(argv.autoRestartUntilMergeable, true);
  await runWatchWithProgress({
    params,
    lib: { isConsoleTimestampsEnabled: noop, setConsoleTimestamps: noop },
    run: () => {
      assert.equal(monitoringFollowsSession(argv), true);
      return { success: true, reason: 'merged' };
    },
  });
  assert.equal(monitoringFollowsSession(argv), false);
  for (const malformed of ['', '{', '{}', '{"push":false}']) {
    writeFileSync(file('permissions'), malformed);
    assert.ok((await checkMergePermissions('o', 'r')).error);
  }
  writeFileSync(file('permissions'), '{"push":false,"maintain":false,"admin":false}');
  assert.equal((await runAutoMergePreflight(params)).result.reason, 'insufficient_permissions');
});
