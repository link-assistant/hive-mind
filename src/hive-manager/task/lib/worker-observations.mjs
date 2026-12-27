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
function matches(patterns, line) {
  return Object.keys(patterns).filter(key => patterns[key].test(line));
}

export function workerEvent(line) {
  const data = line.replace(/^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z +)?(?:\[(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z|INFO)\] +)*/, '');
  if (!data.startsWith('{')) return;
  try {
    return JSON.parse(data);
  } catch {
    // A bounded segment can end inside an event.
  }
}

// Track the same command within this attempt only. Expose its segment line
// and numeric exit, never the key, argv, directory or output.
export function segmentObservations() {
  const pending = new Map();
  const commands = [];
  const counts = {};
  let omitted = 0;
  function record(line, number, item) {
    const command = item?.type === 'command_execution';
    const labels = matches(diagnostics, line);
    const details = [...labels, ...matches(signals, line)];
    for (const key of details) counts[key] = (counts[key] || 0) + 1;
    if (command && Number.isSafeInteger(item.exit_code)) {
      const key = item.command && JSON.stringify([item.cwd, item.command]);
      if (item.exit_code === 0 && key) {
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
