import { validPath } from './hosts.mjs';
import { currentHost } from './context.mjs';

// Discard credentials and reject local paths or remotes on a different host.
export function remoteRepositoryPath(url, host = currentHost()) {
  if (typeof url !== 'string') return null;
  const address = url.replace(/\r?\n$/, '');
  if (/\s/.test(address)) return null;
  const remote = /^(?:https:\/\/(?:[^/@]+@)?|ssh:\/\/git@)([\w.-]+)\/([^:]+?)(?:\.git)?$/.exec(address) ?? /^git@([\w.-]+)[:/]([^:]+?)(?:\.git)?$/.exec(address);
  if (!remote || remote[1].toLowerCase() !== host.hostname || !validPath(remote[2])) return null;
  const depth = remote[2].split('/').length;
  return depth === 2 || (depth > 2 && host.hostname === 'gitlab.com') ? remote[2] : null;
}

export async function branchPushRepository({ $, tempDir, branchName }) {
  try {
    const command = $({ cwd: tempDir, mirror: false, capture: true, signal: AbortSignal.timeout(2500) });
    const target = await command`git for-each-ref ${'--format=%(push:remotename)'} ${'refs/heads/' + branchName}`;
    if (target.code !== 0 || target.signal || target.killed) return null;
    const remote = target.stdout.toString().replace(/\r?\n$/, '') || 'origin';
    if (/\s/.test(remote)) return null;
    const result = await command`git remote get-url --push --all -- ${remote}`;
    if (result.code === 0 && !result.signal && !result.killed) return remoteRepositoryPath(result.stdout.toString());
  } catch {
    // No push remote yet. The caller still has the repository chosen at clone time.
  }
  return null;
}
