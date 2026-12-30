/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeTaskEvidence } from '../src/hive-manager/task/lib/evidence.mjs';

const event = item => JSON.stringify({ type: 'item.completed', item });
const shell = (command, exitCode, extra = {}) => event({ type: 'command_execution', command, exit_code: exitCode, ...extra });
const browser = (tool, extra = {}) => event({ type: 'mcp_tool_call', server: 'playwright', tool, arguments: { url: 'private-url' }, status: 'completed', ...extra });
function evidence(lines) {
  const result = summarizeTaskEvidence({ available: true, text: lines.join('\n') }, { exitCode: 0 });
  assert.equal(result.possibleFalseSuccess, false);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  return result;
}

test('retry and recovery require the same action, workspace and a confirmed result', () => {
  const result = evidence([shell('npm test', 1, { cwd: 'private-dir' }), shell('npm test', 0, { cwd: 'different' }), shell('npm test', 2, { cwd: 'private-dir' }), shell('npm test', 0, { cwd: 'private-dir' }), browser('browser_navigate', { result: { isError: true } }), browser('browser_navigate', { status: 'failed' }), browser('browser_navigate', { result: { isError: false } }), browser('browser_run_code', { status: 'failed' }), browser('browser_take_screenshot', { error: { message: 'private-failure' } })]);
  assert.equal(result.toolEvidence.failedTools, 4);
  assert.deepEqual(result.actionEvidence, [
    { operation: 'test', firstLine: 1, failures: 2, recoveredLine: 4 },
    { operation: 'browserNavigate', firstLine: 5, failures: 2, recoveredLine: 7 },
    { operation: 'browserRunCode', firstLine: 8, failures: 1 },
    { operation: 'browserScreenshot', firstLine: 9, failures: 1 },
  ]);
});

test('nonmatches, expected negatives, quoted failures and inconclusive results are separate', () => {
  const quoted = shell('private-command', 3);
  const result = evidence([shell('rg needle', 1, { aggregated_output: '' }), shell('private-command', 3, { expected_exit_code: 3 }), shell('echo test', 0, { aggregated_output: quoted }), shell('rg a | false', 1), shell('rg a | false', null, { status: 'completed' }), shell('rg b', 2)]);
  assert.equal(result.failedCommands, 4);
  assert.deepEqual(
    result.actionEvidence.map(item => item.operation),
    ['searchNonmatch', 'expectedExit', 'shell', 'shell']
  );
  assert.equal(result.toolEvidence.unconfirmedActions, 2);
  assert.equal(result.toolEvidence.recoveredActions, undefined);
});

test('turn diagnostics refer to the original record even after another turn begins', () => {
  const prefix = '[STDERR] 2026-12-28T00:00:00Z WARN codex_core::tool_router: ';
  const result = evidence(['{"type":"turn.started","turn_id":"private-first"}', '{"type":"turn.started","turn_id":"private-next"}', prefix + 'dropping turn-scoped item for unknown turn id turn_id=private-first item_id=private-key', prefix + 'dropping turn-scoped item for unknown turn id turn_id=private-first item_id=private-key', prefix + 'dropping turn-scoped item for unknown turn id turn_id=private-absent', prefix + 'tool call failed: invalid arguments: private-text', prefix + 'tool call failed: Unknown process id private-pid', shell('echo', 0, { aggregated_output: prefix + 'tool call failed: rejected by policy' })]);
  assert.deepEqual(result.droppedItems, [
    { firstLine: 3, turnLine: 1, records: 2 },
    { firstLine: 5, records: 1 },
  ]);
  assert.equal(result.providerEvidence.invalidToolArguments, 1);
  assert.equal(result.providerEvidence.unknownProcess, 1);
  assert.equal(result.providerEvidence.rejectedCommands, undefined);
});

test('explicit hook bypass evidence survives successful commands without quoting private arguments', () => {
  const result = evidence([shell('git commit --no-verify -m "private-message"', 0), shell(['git', 'commit', '-n', '-m', 'private-message'], 1), shell("git commit -m 'text --no-verify'", 0), shell('echo "git commit --no-verify"', 0), shell('git push -n', 0), shell("/bin/bash -lc 'git add . && git push --no-verify'", 0), shell(['git', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'test'], 0), shell('HUSKY=0 git commit -m test', 0), shell('git commit -m --no-verify', 0), shell('git commit -- --no-verify', 0)]);
  assert.equal(result.toolEvidence.hookBypassRequests, 5);
  assert.equal(result.failedCommands, 1);
});
