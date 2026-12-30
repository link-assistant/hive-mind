/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { correlateProcesses, parseStartCommandLogMetadata, formatProcessDebugReport } from '../src/lib/runtime/process-debug.mjs';
import { signalOrphanedAgentTrees } from '../src/lib/cli/cleanup/os.mjs';

const taskUrl = 'https://github.com/o/r/issues/12';
const workspace = '/tmp/gh-issue-solver-123';
const processRow = { exe: '/bin/codex', pid: 900001, ppid: 1, startTicks: 43, state: 'S', commandName: 'codex', cmdline: 'codex exec ' + taskUrl, cwd: workspace };
const terminal = { sessionId: 'old', taskUrl, workspace, status: 'executed', tool: 'codex' };
const report = (row = {}, sessions = [terminal]) => correlateProcesses({ processes: [{ ...processRow, ...row }], sessions });

test('a mention, a service, a missing parent or a reused PID alone cannot identify orphaned work', () => {
  for (const row of [{ commandName: 'node', cmdline: 'node viewer.js codex ' + taskUrl }, { cmdline: 'codex app-server ' + taskUrl }, { ppid: null }, { state: 'Z' }, { pid: true }, { pid: '9e5' }, { cwd: workspace + '4', cmdline: 'codex exec ' + taskUrl + '3' }, { cwd: workspace + '/../other' }, { cmdline: 'codex exec ' + taskUrl + '3' }]) assert.equal(report(row).orphans.length, 0, JSON.stringify(row));
  assert.equal(report({ cwd: null, cmdline: 'codex exec' }, [{ ...terminal, processIds: { childPid: processRow.pid } }]).orphans.length, 0);
  assert.equal(report().orphans.length, 1);
});

test('a competing live or equally plausible session vetoes cleanup', () => {
  for (const second of [{ status: 'executing' }, { status: 'failed' }, { status: 'running', taskUrl: null }]) {
    assert.equal(report({}, [terminal, { ...terminal, ...second, sessionId: 'other' }]).orphans.length, 0);
  }
});

test('provider identity and agent argv survive correlation without leaking tokens', () => {
  for (const url of ['https://gitlab.com/group/r/-/issues/12', 'https://bitbucket.org/group/r/issues/12']) {
    assert.equal(parseStartCommandLogMetadata({ text: 'Command: solve ' + url }).taskUrl, url);
  }
  const record = report({ commandName: 'node', argv: ['node', '/v/@link-assistant/agent/dist/cli.js', '--prompt', taskUrl], cmdline: 'node agent --token=private-canary ' + taskUrl }, [{ ...terminal, tool: 'agent', logPath: '--token=private-canary' }]);
  assert.equal(record.items[0].agentKind, 'agent');
  assert.doesNotMatch(formatProcessDebugReport(record), /private-canary/);
});

test('a different process generation at either observation cannot receive a signal', t => {
  const calls = [];
  t.mock.method(process, 'kill', pid => calls.push(pid));
  const child = { pid: 900002, ppid: 900001, startTicks: 48, commandName: 'worker' };
  const signal = (root, readStat) => signalOrphanedAgentTrees(report(), { snapshot: () => [root, child], readStat });
  const replacement = { ...processRow, startTicks: 55 };
  const current = pid => (pid === processRow.pid ? processRow : child);
  signal(replacement, current);
  signal(processRow, () => replacement);
  signal(processRow, pid => (pid === processRow.pid ? replacement : child));
  signal({ ...processRow, exe: null }, current);
  assert.deepEqual(calls, []);
  signal({ ...processRow, cmdline: 'codex   exec ' + taskUrl }, current);
  assert.deepEqual(calls, [child.pid, processRow.pid]);
});
