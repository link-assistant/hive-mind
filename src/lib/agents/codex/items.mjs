const createEmptyCodexItemUsage = () => ({
  inputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  totalTokens: null,
});
const hasIdentity = id => typeof id === 'string' && id.trim().length > 0;
const terminal = new Set(['completed', 'failed', 'cancelled', 'canceled', 'declined']);
const upsertById = (items, nextItem) => {
  const existingIndex = hasIdentity(nextItem.id) ? items.findIndex(item => item.id === nextItem.id) : -1;
  if (existingIndex >= 0) {
    if (terminal.has(items[existingIndex].status) && !terminal.has(nextItem.status)) return;
    items[existingIndex] = { ...items[existingIndex], ...nextItem };
  } else {
    items.push(nextItem);
  }
};

export const upsertCodexSubAgentCall = (subAgentCalls, item, requestedModelId = null) => {
  const nextCall = {
    id: item.id || null,
    description: item.prompt || `${item.tool || 'collab_tool_call'} via codex`,
    model: requestedModelId || null,
    tool: item.tool || null,
    senderThreadId: item.sender_thread_id || null,
    receiverThreadIds: Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [],
    agentsStates: item.agents_states || {},
    status: item.status || null,
    usage: (hasIdentity(item.id) && subAgentCalls.find(call => call.id === item.id)?.usage) || createEmptyCodexItemUsage(),
  };
  upsertById(subAgentCalls, nextCall);
};
export const upsertCodexCommandExecution = (commandExecutions, item) => {
  upsertById(commandExecutions, {
    id: item.id || null,
    command: item.command || null,
    aggregatedOutput: item.aggregated_output || '',
    exitCode: item.exit_code ?? null,
    status: item.status || null,
  });
};
export const upsertCodexFileChange = (fileChanges, item) => {
  upsertById(fileChanges, {
    id: item.id || null,
    status: item.status || null,
    changes: Array.isArray(item.changes)
      ? item.changes.map(change => ({
          path: change?.path || null,
          kind: change?.kind || null,
        }))
      : [],
  });
};
export const upsertCodexMcpToolCall = (mcpToolCalls, item) => {
  upsertById(mcpToolCalls, {
    id: item.id || null,
    server: item.server || null,
    tool: item.tool || null,
    arguments: item.arguments ?? null,
    result: item.result ?? null,
    error: item.error ?? null,
    status: item.status || null,
  });
};

export const upsertCodexWebSearch = (webSearches, item) => {
  upsertById(webSearches, {
    id: item.id || null,
    searchId: item.id || null,
    query: item.query || null,
    action: item.action || null,
  });
};
export const upsertCodexTodoList = (todoLists, item) => {
  upsertById(todoLists, {
    id: item.id || null,
    items: Array.isArray(item.items)
      ? item.items.map(todo => ({
          text: todo?.text || '',
          completed: !!todo?.completed,
        }))
      : [],
  });
};
export const upsertCodexItemError = (itemErrors, item) => {
  upsertById(itemErrors, {
    id: item.id || null,
    message: item.message || '',
  });
};
