/** Socket errors, signals and partial output leave ownership unknown. */
export function dockerObjectAbsent(kind, name, result) {
  if (!name || result?.code !== 1 || result.signal || result.killed || result.stdout?.toString().trim()) return false;
  const diagnostic = result.stderr
    ?.toString()
    .trim()
    .replace(/^(?:Error(?: response from daemon)?: )/iu, '');
  if (kind === 'volume' && diagnostic === 'get ' + name + ': no such volume') return true;
  return diagnostic === 'No such ' + kind + ': ' + name || (kind === 'container' && diagnostic === 'No such object: ' + name) || (kind === 'network' && diagnostic === 'network ' + name + ' not found');
}

export const dockerContainerAbsent = (name, result) => dockerObjectAbsent('container', name, result);

export { confirmedResult as confirmedDockerResult, confirmedExecOutput as confirmedDockerOutput } from '../runtime/exec-receipt.mjs';
