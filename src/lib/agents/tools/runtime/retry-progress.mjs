import { observeWorker } from '../../../cli/tasks/worker-checkpoint.mjs';
import { classifyRetryableError } from './retry.mjs';

const nonBlank = value => typeof value === 'string' && !!value.trim();
const failed = event => Boolean(event?.error || event?.is_error || event?.isError || event?.isApiErrorMessage || [event?.status, event?.state, event?.state?.status].some(value => typeof value === 'string' && /^(?:failed|failure|error|cancelled|canceled|aborted|interrupted)$/i.test(value)));

// Only provider work counts as recovery. Startup, heartbeats, synthetic API
// errors and tool-result text quoting an outage cannot replenish a retry budget.
export const isRetryProgressEvent = (tool, data) => {
  if (!data || typeof data !== 'object' || failed(data)) return false;
  const hasText = text => nonBlank(text) && !classifyRetryableError(text).isRetryable;
  if (tool === 'codex') {
    if (data.type !== 'item.completed' || !data.item || failed(data.item) || failed(data.item.result)) return false;
    const item = data.item;
    if (['agent_message', 'reasoning'].includes(item.type)) return hasText(item.text);
    if (item.type === 'command_execution') return item.status === 'completed' && item.exit_code === 0;
    return ['file_change', 'mcp_tool_call', 'web_search'].includes(item.type) && item.status === 'completed';
  }
  if (['claude', 'qwen'].includes(tool)) {
    if (data.type !== 'assistant' || failed(data.message)) return false;
    const content = data.message?.content;
    return Array.isArray(content) && content.some(block => !failed(block) && ((block?.type === 'tool_use' && nonBlank(block.id) && nonBlank(block.name)) || (['text', 'thinking'].includes(block?.type) && hasText(block.text ?? block.thinking))));
  }
  if (['agent', 'opencode'].includes(tool)) {
    if (failed(data.part) || failed(data.part?.state)) return false;
    if (data.type === 'text') return hasText(data.text ?? data.part?.text);
    return data.type === 'tool_use' && (nonBlank(data.id) || nonBlank(data.part?.callID));
  }
  if (tool === 'antigravity' && data.event === 'step_update') {
    const step = data.step_update;
    if (failed(step) || failed(step?.tool_info)) return false;
    return (step?.step_type === 'agent_response' && hasText(step.text_delta)) || (step?.state === 'DONE' && nonBlank(step.tool_info?.name));
  }
  if (tool === 'gemini') {
    return data.type === 'message' && data.role === 'assistant' && hasText(data.content);
  }
  return false;
};

export const createRetryProgressObserver = ({ tool, budget, argv, onRecovery, log }) => {
  let recovered = false;
  return {
    observe(data) {
      const progress = isRetryProgressEvent(tool, data);
      observeWorker(data, progress);
      if (!progress || !budget.recordProgress()) return;
      // Both backoff and fallback attempts describe the continuous outage.
      argv._capacityRetryCount = 0;
      onRecovery();
      recovered = true;
    },
    async flushLog() {
      if (!recovered) return;
      recovered = false;
      await log(`   ${tool} made progress; transient retry budget and consecutive retry counts reset`, { verbose: true });
    },
  };
};
