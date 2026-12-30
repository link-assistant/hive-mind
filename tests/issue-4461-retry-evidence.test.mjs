/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getTerminalEventCompletionHealth } from '../src/lib/agents/tools/runtime/run-health.mjs';
import { isRetryProgressEvent } from '../src/lib/agents/tools/runtime/retry-progress.mjs';

test('only observed positive integer terminal event counts can complete active work', () => {
  for (const eventCounts of [Object.create({ result: 1 }), { result: '0' }, { result: -1 }, { result: true }, { result: Infinity }, null]) {
    assert.equal(getTerminalEventCompletionHealth({ hadActivity: true, eventCounts }).incompleteSession, true);
  }
  assert.equal(getTerminalEventCompletionHealth({ hadActivity: true, eventCounts: { result: 1 } }).healthy, true);
});

test('disk diagnostics are sanitized before truncation and remain supporting evidence', () => {
  const token = 'ghp_' + 'S'.repeat(36);
  const health = getTerminalEventCompletionHealth({ hadActivity: true, eventCounts: { result: 1 }, diskEvidenceTexts: [{ source: token, text: 'ENOSPC ' + 'x'.repeat(270) + ' ' + token }, null] });
  assert.equal(health.healthy, true);
  assert.equal(health.diskEvidence.length, 1);
  assert.doesNotMatch(JSON.stringify(health.diskEvidence), /ghp_S/);
});

test('failed and empty work cannot replenish a continuous outage budget', () => {
  for (const [tool, event] of [
    ['codex', { type: 'item.completed', item: { type: 'agent_message', status: 'failed', text: 'failed work' } }],
    ['codex', { type: 'item.completed', item: { type: 'mcp_tool_call', status: 'completed', result: { isError: true } } }],
    ['claude', { type: 'assistant', message: { content: [{ type: 'tool_use' }] } }],
    ['qwen', { type: 'assistant', message: { content: [{ type: 'text', text: 'failed', is_error: true }] } }],
    ['opencode', { type: 'tool_use', id: true }],
    ['agent', { type: 'tool_use', part: { callID: 'tool', state: { status: 'error' } } }],
    ['antigravity', { event: 'step_update', step_update: { step_type: 'agent_response', state: 'ERROR', text_delta: 'failed' } }],
    ['antigravity', { event: 'step_update', step_update: { state: 'DONE', tool_info: {} } }],
    ['gemini', { type: 'message', role: 'assistant', status: 'cancelled', content: 'stopped' }],
  ])
    assert.equal(isRetryProgressEvent(tool, event), false, tool);
  assert.equal(isRetryProgressEvent('antigravity', { event: 'step_update', step_update: { state: 'DONE', tool_info: { name: 'write_file' } } }), true);
  assert.equal(isRetryProgressEvent('opencode', { type: 'tool_use', part: { callID: 'tool', state: { status: 'completed' } } }), true);
});
