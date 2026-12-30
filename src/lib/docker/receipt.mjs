/** Socket errors, signals and partial output leave ownership unknown. */
export function dockerObjectAbsent(kind, name, result) {
  if (!name || result?.code !== 1 || result.signal || result.killed || result.stdout?.toString().trim()) return false;
  const diagnostic = result.stderr
    ?.toString()
    .trim()
    .replace(/^(?:Error(?: response from daemon)?: )/iu, '');
  return diagnostic === 'No such ' + kind + ': ' + name || (kind === 'container' && diagnostic === 'No such object: ' + name) || (kind === 'network' && diagnostic === 'network ' + name + ' not found');
}

export const dockerContainerAbsent = (name, result) => dockerObjectAbsent('container', name, result);

export function confirmedDockerResult(result) {
  return result != null && !result.error && (result.ok === undefined || result.ok === true) && (result.success === undefined || result.success === true);
}

// Only resolved execFile results with complete text output are usable.
// An empty Buffer or stream is truthy even when it contains no diagnostic.
export function confirmedDockerOutput(result) {
  return confirmedDockerResult(result) && typeof result.stdout === 'string' && !result.stderr?.toString() && !result.signal && !result.killed && (result.code === undefined || result.code === 0);
}
