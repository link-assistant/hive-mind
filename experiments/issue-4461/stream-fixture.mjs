#!/usr/bin/env node
import process from 'node:process';
import console from 'node:console';
// Local protocol fixture for the real agent-commander subprocess adapter.
import assert from 'node:assert/strict';
const args = process.argv.slice(2);
for (const [flag, value] of [
  ['--model', 'gemini-3.1-pro'],
  ['--effort', 'high'],
  ['--conversation', 'resuming'],
  ['--output-format', 'stream-json'],
])
  assert.equal(args[args.indexOf(flag) + 1], value, flag);
const send = data => console.log(JSON.stringify(data));
send({ event: 'init', conversation_id: 'resuming' });
send({ event: 'step_update', step_update: { id: 1, step_type: 'tool', state: 'DONE', tool_info: { id: 'call', name: 'list_dir', output: 'ok' }, usage: { input_tokens: 8 } } });
send({ event: 'result', result: { conversation_id: 'resuming', status: 'SUCCESS', response: 'finished', usage: { input_tokens: 8 } } });
