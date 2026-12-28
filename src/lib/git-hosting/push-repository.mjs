import { currentHost } from './context.mjs';

// Discard credentials and reject local paths or remotes on a different host.
export function remoteRepositoryPath(url, host = currentHost()) {
  const remote = /^(?:https:\/\/(?:[^/@]+@)?|(?:ssh:\/\/)?git@)([\w.-]+)[:/]([\w.-]+(?:\/[\w.-]+)*\/[\w.-]+?)(?:\.git)?$/.exec(url.trim());
  return remote?.[1].toLowerCase() === host.hostname ? remote[2] : null;
}

export async function branchPushRepository({ $, tempDir, branchName }) {
  try {
    const command = $({ cwd: tempDir, mirror: false, capture: true, signal: AbortSignal.timeout(2500) });
    const target = await command`git for-each-ref ${'--format=%(push:remotename)'} ${'refs/heads/' + branchName}`;
    const remote = (target.code === 0 && target.stdout.toString().trim()) || 'origin';
    const result = await command`git remote get-url --push -- ${remote}`;
    if (result.code === 0) return remoteRepositoryPath(result.stdout.toString());
  } catch {
    // No push remote yet. The caller still has the repository chosen at clone time.
  }
  return null;
}
