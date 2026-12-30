// command-stream can finish with code zero and only a prefix of the output.
export function completeGitOutput(result) {
  return result?.code === 0 && !result.signal && !result.error && result.stdout != null && ['stdout', 'stderr'].every(key => (result.captureStatus?.[key] ?? 'complete') === 'complete');
}

export function gitOutput(result, operation) {
  if (!completeGitOutput(result)) throw new Error('Incomplete Git result for ' + operation);
  return result.stdout.toString();
}

export function gitObjectId(result, operation) {
  const value = gitOutput(result, operation).trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) throw new Error('Invalid Git object for ' + operation);
  return value;
}
