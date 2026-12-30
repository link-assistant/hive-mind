export function confirmedResult(result) {
  return result != null && !result.error && (result.ok === undefined || result.ok === true) && (result.success === undefined || result.success === true);
}

// Only resolved execFile results with complete text output are usable.
// An empty Buffer or stream is truthy even when it contains no diagnostic.
export function confirmedExecOutput(result) {
  return confirmedResult(result) && typeof result.stdout === 'string' && !result.stderr?.toString() && !result.signal && !result.killed && (result.code === undefined || result.code === 0);
}

// command-stream results must carry an explicit exit code even when stdout is empty.
export function confirmedCommand(result) {
  return confirmedResult(result) && result.code === 0 && (result.exitCode === undefined || result.exitCode === 0) && !result.signal && !result.killed && !result.truncated && !result.timedOut;
}
