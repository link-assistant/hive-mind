// Fixed labels only. Command output can include replayed CI or a negative
// test fixture. An observed string alone cannot identify a broken dependency.
const diagnostics = {
  missingTool: /cannot find (?:package|module)|command not found|(?:phpcs|patchperl).*not found/i,
  compiler: /compilation (?:aborted|failed)|compiler error|could not compile/i,
  dependency: /failed to select a version|could not resolve dependency|ERESOLVE/i,
  registry: /registry.*(?:failed|error|timeout)|certificate verify failed|TLS handshake|CERT_HAS_EXPIRED/i,
  assertion: /assertionerror|test failed|ERROR: test_/i,
  lint: /lint error|linting failed|duplicate code|duplicate-code|unpinned image/i,
  ignoredTests: /tests? ignored|\b[1-9]\d* ignored\b/i,
  browserCrash: /browser.*crash|target page, context or browser has been closed/i,
};
const signals = {
  analytics: /analytics.*fail/i,
  pricing: /pricing.*(?:unavailable|not found)/i,
  modelRefresh: /refresh.*models?.*timed? out/i,
  hookMissing: /pre-commit.*(?:missing|not installed)/i,
  deprecated: /deprecated/i,
  largeDiff: /diff is .*MB.*measuring it/i,
  policy: /policy rejection|rejected by policy/i,
  echo: /ignor(?:e|ing|ed).*protocol echo/i,
  goalConflict: /goal conflict/i,
  emptyFinal: /empty final message/i,
  truncation: /truncated output/i,
  emptyProbe: /playwright rows=0\b/i,
  registration: /playwright.*registration succeeded/i,
  browserFailure: /browser_\w+ failed|execution context was destroyed/i,
  missingMarker: /could not safely detect initial commit/i,
  unknownTurn: /unknown turn|turn not found/i,
  providerRetry: /responses_retry: retrying response stream/i,
  pollRetry: /getUpdates retry/i,
  pollFailure: /getUpdates failed/i,
  authRead: /failed to read Codex auth/i,
  subscriptionDenied: /subscription.*401/i,
  missingUsage: /no usable windows/i,
  accessVerified: /access verified.*resuming/i,
  aborted: /user aborted a request|AbortError/i,
  failedDelivery: /could not send peer discovery message/i,
  metrics: /host-metrics.*(?:error|fail)|df: .*No such file or directory/i,
  unsafeConfig: /unsafe, unreadable or unparseable/i,
  gateTimeout: /wrapper timed out waiting for startup release/i,
  storageFailure: /receipt persistence failed|SQLITE_FULL|ENOSPC|EDQUOT/i,
  oomObservation: /oom_kill=[1-9]|OOMKilled:\s*true/i,
};
// Worker warnings only. Never run these over a command's output or a
// serialized assistant response. A notice is not proof of a remote outcome.
export const workerWarnings = {
  ciWaitExpired: /^CI\/CD still running after [\dhms .:]+; starting anyway$/i,
  dependencyHashWarnings: /^(?:WARNING[: ]+)?pip-audit\b.{0,160}\bhash(?:es)?\b/i,
  safetyRejections: /^(?:command|operation|tool call) rejected (?:by|due to) (?:the )?(?:safety|execution) policy/i,
  unsupportedPricing: /^Codex public pricing estimate unavailable: Model pricing not found/i,
  browserProbeInconclusive: /^Playwright MCP 'mcp list' probe was inconclusive/,
  assignmentDenied: /^(?:Note:\s*)?Could not assign \(no permission\)/,
  hooksUnavailable: /^(?:Git hooks: )?(?:No executable pre-commit hook in the active Git hooks directory|(?:- )?`?\.pre-commit-config\.yaml`? is present, but the `?pre-commit`? tool is not installed)/,
  attachmentPrivacyWarnings: /^SECURITY WARNING: --attach-logs is ENABLED/,
  workflowRejectionNotices: /^Workflow push rejected:/,
  sanitizerBlocks: /^Error running gh-upload-log: .*credential sanitization failed/i,
  attachmentFailures: /^(?:(?:Final|Updated) log attachment did not succeed|Error attaching (?:final|updated) log:)/,
  deprecatedSettings: /^(?:warning:\s*)?.{0,10}(?:model_reasoning_summary|service_tier|model_reasoning_effort)\b.{0,80}\bdeprecated/i,
  catalogueFallbacks: /^(?:Codex catalogue unavailable\. Using the bundled|failed to (?:fetch|refresh) (?:available |remote )?models|(?:using|falling back to) (?:the )?(?:bundled|cached|local) model (?:list|catalog))/i,
};

function matches(patterns, line) {
  return Object.keys(patterns).filter(key => patterns[key].test(line));
}

export function workerEvent(line) {
  const data = line.replace(/^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z +)?(?:\[(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z|INFO|STDOUT)\] +)*/, '');
  if (!data.startsWith('{')) return;
  try {
    return JSON.parse(data);
  } catch {
    // A bounded segment can end inside an event.
  }
}

// Thread IDs are private correlation keys. A numeric scope cannot collide
// with a named thread, even when a segment starts mid-stream.
export function threadScope() {
  let current = 0,
    anonymous = 0;
  return event => {
    const id = typeof event?.thread_id === 'string' && event.thread_id;
    if (event?.type === 'thread.started') current = id || ++anonymous;
    return id || current;
  };
}

// Track the same command within this attempt only. Expose its segment line
// and numeric exit, never the key, argv, directory or output.
export function segmentObservations() {
  const pending = new Map();
  const commands = [];
  const counts = {};
  let omitted = 0;
  function record(line, number, item, thread) {
    const command = item?.type === 'command_execution';
    const labels = command && !item.exit_code ? [] : matches(diagnostics, line);
    const details = command ? labels : [...labels, ...matches(signals, line)];
    for (const key of details) counts[key] = (counts[key] || 0) + 1;
    if (command && Number.isSafeInteger(item.exit_code)) {
      const key = item.command && JSON.stringify([thread, item.cwd, item.command]);
      if (item.exit_code === 0 && key && !item.error && (!item.status || item.status === 'completed')) {
        for (const failure of pending.get(key) || []) failure.laterPassLine = number;
        pending.delete(key);
      } else if (item.exit_code !== 0) {
        if (commands.length === 40) omitted++;
        else {
          const failure = { line: number, exitCode: item.exit_code, signals: labels };
          commands.push(failure);
          if (key) {
            if (!pending.has(key)) pending.set(key, []);
            pending.get(key).push(failure);
          }
        }
      }
    }
    if (command && (labels.length || item.exit_code)) return 'command';
    if (labels.length) return 'command';
    if (details.length) return 'diagnostic';
  }
  return { record, summary: () => ({ signals: counts, ...(commands.length && { commands }), ...(omitted && { omittedCommands: omitted }) }) };
}

// Count observations separately from outcomes. One resumed history can
// repeat a drop, and error + turn.failed can describe a single quota wait.
// Only fixed labels and cardinalities leave this reader.
export function providerObservations() {
  const counts = {};
  const turns = new Set(),
    pairs = new Set(),
    waits = new Set();
  const scope = threadScope();
  const active = new Map();
  const waiting = new Set();
  let current = 0,
    resumed = false;
  const count = key => (counts[key] = (counts[key] || 0) + 1);

  const turnLines = new Map(),
    drops = new Map();
  function diagnostic(line, number) {
    const record = /^(?:\[STDERR\]\s*)?(?:\d{4}-\d\d-\d\dT[\d:.]+Z\s+)?(?:WARN|ERROR)\s+(?:codex[_:][^ ]*|statsig[^ ]*)\s+(.+)/i.exec(line);
    const warning = record?.[1] || line.replace(/^(?:\[STD(?:ERR|OUT)\]\s*)?(?:(?:⚠️?|ℹ️?|❌)\s*)?/, '');
    for (const label of matches(workerWarnings, warning)) count(label);
    if (!record) return;
    if (/dropping turn-scoped item for unknown turn id/i.test(line)) {
      count('unknownTurnDrops');
      if (resumed || /thread\/resume/.test(line)) count('dropsDuringResume');
      const id = /\bturn_id[=: ]+["']?([\w-]+)/i.exec(line)?.[1] ?? /\bturn[_ ]id[=: ]+["']?([\w-]+)/i.exec(line)?.[1];
      const item = /\bitem[_ ]id[=: ]+["']?([\w-]+)/i.exec(line)?.[1];
      if (id) {
        turns.add(JSON.stringify([current, id]));
        const key = JSON.stringify([current, id, item || number]);
        let entry = drops.get(key);
        if (!entry && drops.size < 128) {
          const turnLine = turnLines.get(JSON.stringify([current, id]));
          entry = { firstLine: number, ...(turnLine && { turnLine }), records: 0 };
          drops.set(key, entry);
        }
        if (entry) entry.records++;
        else count('omittedDropRecords');
      }
      if (id && item) pairs.add(JSON.stringify([current, id, item]));
    } else if (/tool[_: -]?router/i.test(line)) {
      const detail = record[1];
      if (/invalid arguments|invalid tool (?:input|arguments)/i.test(detail)) count('invalidToolArguments');
      else if (/unknown process|process .*not found/i.test(detail)) count('unknownProcess');
      else if (/patch.*(?:context|failed|mismatch)|failed to find expected lines/i.test(detail)) count('patchMismatch');
      else if (/reject|denied|not allowed/i.test(detail)) count('rejectedCommands');
      else count('otherRouterDiagnostics');
    } else if (/statsig/i.test(line)) count('statsigWarnings');
    else if (/analytics/i.test(line)) count('analyticsWarnings');
    else if (/model.*cache.*ttl|cache.*ttl.*model/i.test(line)) count('invalidCacheTtl');
    else if (/refresh.*models?.*tim(?:e[ds]? out|eout)|models?.*refresh.*tim(?:e[ds]? out|eout)/i.test(line)) count('modelRefreshTimeouts');
    else if (/websocket/i.test(line)) count('webSocketWarnings');
    else if (/mcp.*(?:startup|initializ|start.*failed)/i.test(line)) {
      const message = record[1].replace(/"(?:[^"\\]|\\.)*"/g, '');
      const required = /\brequired\b/i.test(message) && !/\b(?:optional|not\s+required|never\s+required|non-required|required\s*[:=]\s*false)\b/i.test(message);
      count(required ? 'requiredMcpWarnings' : 'mcpWarnings');
    }
  }

  function stream(event, number) {
    const thread = scope(event);
    if (event.type === 'thread.started') {
      current = thread;
      resumed = event.resumed === true;
      active.delete(thread);
    }
    const state = active.get(thread) || {};
    if (event.type === 'turn.started') {
      const turn = event.turn_id;
      if (typeof turn === 'string' && turnLines.size < 4096) {
        const key = JSON.stringify([thread, turn]);
        if (!turnLines.has(key)) turnLines.set(key, number);
      }
      active.set(thread, { turn });
    }
    if (event.type === 'error' || event.type === 'turn.failed') {
      const message = event.error?.message || event.message;
      if (typeof message === 'string' && /usage limit|usage_limit_reached|quota exceeded/i.test(message)) {
        state.quota = message;
        active.set(thread, state);
      }
      if (event.type === 'error' && /falling back to (?:http|https)/i.test(message)) count('httpFallbackEvents');
      if (event.type === 'turn.failed' && state.quota) {
        waits.add(JSON.stringify([thread, event.turn_id || state.turn, state.quota]));
        count('quotaFailureRecords');
        waiting.add(thread);
      }
    }
    if (event.type === 'turn.completed' || event.type === 'turn.failed') active.delete(thread);
    if (event.type === 'turn.completed') waiting.delete(thread);
    return thread;
  }
  function summary() {
    if (turns.size) counts.distinctDroppedTurns = turns.size;
    if (pairs.size) counts.distinctDroppedPairs = pairs.size;
    if (waits.size) {
      counts.distinctQuotaFailures = waits.size;
      counts.laterTurnCompleted = waiting.size === 0;
    }
    return counts;
  }
  return { diagnostic, stream, summary, droppedItems: () => [...drops.values()] };
}
