import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { collectErrorText, describeTransientError, isTlsInterruption } from './transient-errors.mjs';

// A clone can emit thousands of progress lines. Keep the first evidence and
// the last failure, including diagnostics split between Git and gh.
export function setupDiagnostic(output) {
  const text = sanitizeCredentialText(collectErrorText(output)).replaceAll('```', '` ` `');
  const lines = [
    ...new Set(
      text
        .split(/[\r\n]/)
        .map(line => line.trim())
        .filter(line => line && !/^Cloning into |^remote: (Counting|Enumerating|Compressing) objects|^(Receiving objects|Resolving deltas):/i.test(line))
    ),
  ];
  const errors = lines.filter(line => /fatal:|error:|failed|EOF|TLS|disconnect|index-pack|incomplete clone|permission denied|HTTP [45]|access denied|not found|no space left/i.test(line));
  const selected = errors.length ? errors : lines;
  return [...new Set([...selected.slice(0, 5), ...selected.slice(-3)])].map(line => line.slice(0, 200)).join('\n');
}

// Manager reports retain only the terminal verdict and publish fixed labels.
// Put the earliest known transport cause ahead of any resulting pack errors.
function transferCause(detail) {
  if (isTlsInterruption(detail)) return ' [TLS interruption]';
  if (/early EOF/i.test(detail)) return ' [early EOF]';
  if (/invalid index-pack output/i.test(detail)) return ' [invalid index-pack output]';
  if (/incomplete clone/i.test(detail)) return ' [incomplete clone]';
  return '';
}

export function repositoryFailure(operation, output, network = describeTransientError(output).transient) {
  const detail = setupDiagnostic(output);
  return `Repository setup failed - ${network ? 'network error during ' : ''}${sanitizeCredentialText(operation)}${network ? transferCause(detail) : ''}${detail ? '\n' + detail : ''}`;
}

export class RepositorySetupError extends Error {}

// Throw before later checkout errors can hide a failed network transfer.
// Keep the existing fallback paths for a missing ref or unavailable fork.
export function checkSetupTransfer(result, operation) {
  if (!Number.isInteger(result?.code) || result.signal || result.error || ['stdout', 'stderr'].some(key => (result.captureStatus?.[key] ?? 'complete') !== 'complete')) throw new RepositorySetupError(repositoryFailure(operation, 'Incomplete or interrupted transfer', false));
  if (result.code !== 0 && describeTransientError(result, { truncatedReplyIsTransient: true }).transient) throw new RepositorySetupError(repositoryFailure(operation, result, true));
}

export function checkSetupFetch(result, remote) {
  checkSetupTransfer(result, `git fetch ${remote}`);
}
