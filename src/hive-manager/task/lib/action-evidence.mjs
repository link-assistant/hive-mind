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

function identity(item, thread) {
  try {
    if (item.type === 'command_execution') return item.command && JSON.stringify([thread, item.type, item.cwd, item.command]);
    if (item.server && item.tool) return JSON.stringify([thread, item.type, item.server, item.tool, item.arguments]);
  } catch {
    // Deeply nested arguments are not safe to compare.
  }
}

// Count explicit bypass requests independently of child status. Observe
// command arguments only, never echoed text, embedded output or hook values.
function bypassArgv(args, nested) {
  let i = 0;
  let bypass = false;
  if (args[i] === 'env') i++;
  while (/^\w+=/.test(args[i])) {
    if (/^(?:HUSKY=0|LEFTHOOK=0|SKIP=.+)$/i.test(args[i])) bypass = true;
    i++;
  }
  if (!nested && /(?:^|\/)(?:ba|z)?sh$/.test(args[i]) && /^-[il]*c$/.test(args[i + 1])) return requestsBypass(args[i + 2], true);
  if (!/(?:^|\/)git$/.test(args[i])) return false;
  i++;
  while (['-c', '-C'].includes(args[i])) {
    if (args[i] === '-c' && /^core\.hooksPath=\/dev\/null$/i.test(args[i + 1])) bypass = true;
    i += 2;
  }
  const action = args[i++];
  if (!['commit', 'merge', 'push', 'rebase', 'am'].includes(action)) return false;
  for (; i < args.length && args[i] !== '--'; i++) {
    if (args[i] === '--no-verify' || (action === 'commit' && args[i] === '-n')) return true;
    if (['-m', '--message', '-F', '--file', '--author', '--date', '-C', '-c', '--template'].includes(args[i])) i++;
  }
  return bypass;
}

function requestsBypass(command, nested = false) {
  if (Array.isArray(command)) return command.every(arg => typeof arg === 'string') && bypassArgv(command, nested);
  if (typeof command !== 'string' || command.length > 65536 || !command.includes('git')) return false;
  let args = [];
  let quote = '';
  let token = '';
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (char === '\\' && quote !== "'") token += command[++i] ?? '';
    else if (quote) {
      if (char === quote) quote = '';
      else token += char;
    } else if (char === "'" || char === '"') quote = char;
    else if (/[\s;&|]/.test(char)) {
      if (token) args.push(token);
      token = '';
      if (/[\n;&|]/.test(char)) {
        if (bypassArgv(args, nested)) return true;
        args = [];
      }
    } else token += char;
  }
  if (token) args.push(token);
  return !quote && bypassArgv(args, nested);
}

export function actionObservations() {
  const pending = new Map();
  const entries = [];
  let omitted = 0,
    hookBypassRequests = 0,
    failedCommands = 0,
    failedTools = 0,
    recoveredActions = 0;
  function observe(item, line, thread) {
    const command = item.type === 'command_execution';
    if (command && requestsBypass(item.command)) hookBypassRequests++;
    const failed = item.status === 'failed' || Boolean(item.error) || item.result?.isError === true || item.result?.is_error === true || (Number.isSafeInteger(item.exit_code) && item.exit_code !== 0);
    if (!failed && !(command ? item.exit_code === 0 && (!item.status || item.status === 'completed') : item.status === 'completed')) return;
    const key = identity(item, thread);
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
  return { observe, summary: () => ({ failedCommands, ...(entries.length && { actionEvidence: entries }), diagnostics: { hookBypassRequests, failedTools, recoveredActions, unconfirmedActions: pending.size, omittedActions: omitted } }) };
}
