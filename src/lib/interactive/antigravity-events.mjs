import { createRawJsonSection, createRedactedRawJsonSection, escapeMarkdown, getToolIcon } from '../github/comments/interactive-mode.shared.mjs';
import { INTERACTIVE_SESSION_STARTED_MARKER } from '../github/comments/tool-comments.mjs';

export const createAntigravityEventHandler = ({ state, postComment, handleAssistantText, imageRenderer, processQueue }) => {
  const textByStep = new Map();
  return async data => {
    state.eventsProcessed++;
    if (data.event === 'init' && data.conversation_id && !state.sessionId) {
      state.sessionId = data.conversation_id;
      state.startTime = Date.now();
      await postComment(`## 🚀 ${INTERACTIVE_SESSION_STARTED_MARKER}\n\n**Tool:** Antigravity CLI\n\n**Session ID:** \`${state.sessionId}\`\n\n${createRawJsonSection(data)}`);
    } else if (data.event === 'step_update') {
      const step = data.step_update;
      if (step?.step_type === 'agent_response') {
        const key = step.step_index;
        const text = ((textByStep.get(key) || '') + (step.text_delta || '')).slice(0, 24_000);
        if (['ERROR', 'FAILED', 'CANCELLED', 'CANCELED'].includes(step.state)) {
          textByStep.delete(key);
          await postComment(`## ❌ Antigravity response failed (\`${step.state}\`)`);
          await processQueue();
          return;
        }
        if (step.state !== 'DONE') {
          textByStep.set(key, text);
          return;
        }
        textByStep.delete(key);
        if (text.trim()) await handleAssistantText({ ...data, step_update: { ...step, text_delta: text } }, text);
      } else if (step?.step_type === 'tool' && ['DONE', 'ERROR'].includes(step.state) && step.tool_info) {
        state.toolUseCount++;
        state.toolResultCount++;
        const { name, output, error } = step.tool_info;
        const toolName = name || step.tool_name || 'Tool';
        const images = await imageRenderer.section([output], `${toolName} image`);
        const detail = `\n\n${createRedactedRawJsonSection(data)}`;
        await postComment(`## ${getToolIcon(toolName)} ${escapeMarkdown(toolName)}\n\n${error || step.state === 'ERROR' ? '❌ Failed' : '✅ Completed'}${images ? '\n\n' + images : ''}${detail}`);
      }
    }
    await processQueue();
  };
};
