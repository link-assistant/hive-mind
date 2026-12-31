import { createInterface } from 'node:readline';
import process from 'node:process';

const flags = process.argv.slice(2);
const option = name => {
  const index = flags.indexOf(name);
  return index < 0 ? undefined : flags[index + 1];
};
const scenario = option('--fixture');
const id = option('--conversation') || 'fixture-session';
const format = option('--output-format');
const send = data => process.stdout.write(JSON.stringify(data) + '\n');
const quotaError = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h5m57s.';

if (scenario === 'empty') {
  process.exitCode = 0;
} else if (scenario === 'quota-text') {
  process.stdout.write(quotaError);
  process.exitCode = 1;
} else if (scenario === 'quota-no-reset' && format === 'stream-json' && !flags.includes('--input-format')) {
  send({ event: 'result', result: { status: 'ERROR', error: 'Individual quota reached.', conversation_id: id } });
} else if (format === 'stream-json' && flags.includes('--input-format')) {
  send({ event: 'init', conversation_id: id, init: { model: option('--model'), permission_mode: 'always-proceed' } });
  let turn = 0;
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.event !== 'user') throw new Error('Invalid event');
    turn++;
    let response = frame.message.content;
    if (response.startsWith('/goal ')) {
      const marker = { 'goal-completed': '\n<!-- GOAL_COMPLETE -->', 'goal-cancelled': '\n<!-- GOAL_CANCELLED -->' }[scenario] || '';
      response = `Goal fixture response${marker}`;
    }
    if (scenario === 'progress') {
      send({ event: 'step_update', step_update: { state: 'DONE', step_type: 'tool', tool_info: { name: 'read_file', parameters: { file: 'README.md' }, output: 'Example documentation' } } });
      send({ event: 'step_update', step_update: { state: 'ERROR', step_type: 'tool', tool_info: { name: 'call_mcp_tool', error: { message: 'Fixture permission denied' } } } });
      send({ event: 'step_update', step_update: { state: 'DONE', step_type: 'subagent', subagent_info: { subagents: [{ type_name: 'research', role: 'explore', conversation_id: 'delegate-id' }] } } });
      send({ event: 'step_update', step_update: { state: 'ACTIVE', step_type: 'agent_response', step_index: 3, text_delta: 'Reviewing ' } });
      send({ event: 'step_update', step_update: { state: 'DONE', step_type: 'agent_response', step_index: 3, text_delta: 'the project.' } });
    } else {
      send({ event: 'step_update', step_update: { state: 'DONE', step_type: 'agent_response', text_delta: response } });
    }
    let usage = { input_tokens: turn * 2, output_tokens: turn * 3, thinking_tokens: 1 };
    if (['pricing', 'partial-usage'].includes(scenario)) {
      const stepUsage = { input_tokens: turn * 90, output_tokens: turn * 25, thinking_tokens: turn * 5, cache_read_tokens: turn * 10 };
      send({ event: 'step_update', step_update: { state: 'ACTIVE', step_type: 'agent_response', usage: stepUsage } });
      send({ event: 'step_update', step_update: { state: 'DONE', step_type: 'agent_response', usage: stepUsage } });
      usage = turn === 1 ? stepUsage : { input_tokens: 270, output_tokens: 75, thinking_tokens: 15, cache_read_tokens: 30 };
      if (scenario === 'partial-usage' && turn === 2) usage = undefined;
    }
    const error = { error: 'authentication required', 'router-policy': 'Error 403, Message: the token has no managed-client binding', quota: quotaError, 'quota-no-reset': 'Individual quota reached.', 'partial-usage': turn === 2 ? 'Fixture quota reached' : undefined }[scenario];
    send({
      event: 'result',
      result: { status: error ? 'ERROR' : 'SUCCESS', error, response, conversation_id: id, num_turns: turn, usage },
    });
  }
} else {
  const response = flags.find(arg => arg.startsWith('--print=')).slice('--print='.length);
  if (format === 'json') send({ status: 'SUCCESS', response, conversation_id: id });
  else if (format === 'stream-json') send({ event: 'result', result: { status: 'SUCCESS', response, conversation_id: id } });
  else process.stdout.write(response);
}
