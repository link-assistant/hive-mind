// Keep operation labels and excerpt line numbers only. Exact arguments stay
// local to the reader. Different workspaces or targets must not clear a failure.
const browserActions = new Map([
  ['navigate', 'browserNavigate'],
  ['take_screenshot', 'browserScreenshot'],
  ['run_code', 'browserRunCode'],
]);
function operation(item) {
  if (item.type === 'mcp_tool_call') {
    if (item.server === 'playwright' || item.server === 'browser') return browserActions.get(String(item.tool).replace(/^browser_/, '')) || 'browserOther';
    return 'mcp';
  }
  if (Number.isSafeInteger(item.expected_exit_code) && item.expected_exit_code === item.exit_code) return 'expectedExit';
  const command = Array.isArray(item.command) ? item.command.join(' ') : item.command;
  if (typeof command !== 'string') return 'shell';
  // Only simple standalone searches have a defined "no match" exit 1.
  // A pipeline, missing stderr or shell wrapper is insufficient evidence.
  if (item.exit_code === 1 && item.aggregated_output === '' && (item.stderr == null || item.stderr === '') && !item.error && /^(?:rg|grep|git grep) [\w/. -]+$/.test(command) && !/ (?:-q|--quiet)\b/.test(command)) return 'searchNonmatch';
  if (/^(?:(?:npm|bun|yarn|pnpm|cargo|go) test|node --test|pytest)(?: |$)/.test(command)) return 'test';
  return 'shell';
}

function identity(item) {
  try {
    if (item.type === 'command_execution') return item.command && JSON.stringify([item.type, item.cwd, item.command]);
    if (item.server && item.tool) return JSON.stringify([item.type, item.server, item.tool, item.arguments]);
  } catch {
    // Deeply nested arguments are not safe to compare.
  }
}

export function actionObservations() {
  const pending = new Map();
  const entries = [];
  let omitted = 0,
    failedCommands = 0,
    failedTools = 0,
    recoveredActions = 0;
  function observe(item, line) {
    const command = item.type === 'command_execution';
    const failed = item.status === 'failed' || Boolean(item.error) || item.result?.isError === true || item.result?.is_error === true || (Number.isSafeInteger(item.exit_code) && item.exit_code !== 0);
    if (!failed && !(command ? item.exit_code === 0 : item.status === 'completed')) return;
    const key = identity(item);
    const previous = key && pending.get(key);
    if (!failed) {
      if (previous) {
        previous.recoveredLine = line;
        pending.delete(key);
        recoveredActions++;
      }
      return;
    }
    if (command) failedCommands++;
    else failedTools++;
    const label = operation(item);
    const expected = label === 'expectedExit' || label === 'searchNonmatch';
    if (previous && !expected) {
      previous.failures++;
      return;
    }
    const entry = { operation: label, firstLine: line, failures: 1 };
    if (entries.length < 128) entries.push(entry);
    else omitted++;
    if (!expected && pending.size < 4096) pending.set(key || Symbol(), entry);
  }
  return { observe, summary: () => ({ failedCommands, ...(entries.length && { actionEvidence: entries }), diagnostics: { failedTools, recoveredActions, unconfirmedActions: pending.size, omittedActions: omitted } }) };
}
