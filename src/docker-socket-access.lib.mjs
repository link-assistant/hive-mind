/**
 * Recognize Docker socket permission failures and explain how to fix them
 * (issue #4261, Section 11).
 *
 * `docker` prints "permission denied while trying to connect to the docker API
 * at unix:///var/run/docker.sock" (older clients: "...to the Docker daemon
 * socket...") when the caller is neither root nor in the `docker` group.
 * Callers that swallow stderr turn that into "no containers", which reads as
 * "nothing to clean up". These helpers let them report the real cause instead.
 */
import { execFileSync } from 'node:child_process';

const PERMISSION_PATTERNS = [/permission denied while trying to connect to the docker/i, /docker\.sock[^\n]*permission denied/i, /permission denied[^\n]*docker\.sock/i];

/** True when `text` is Docker's "cannot reach the socket: permission denied" error. */
export function isDockerSocketPermissionError(text) {
  const value = String(text || '');
  return PERMISSION_PATTERNS.some(pattern => pattern.test(value));
}

/** The first non-empty line of Docker's error output, for one-line reports. */
export function firstErrorLine(text) {
  return (
    String(text || '')
      .split('\n')
      .map(line => line.trim())
      .find(Boolean) || ''
  );
}

/** Actionable advice for a Docker socket permission failure. */
export const DOCKER_SOCKET_PERMISSION_HINT = 'Run this command as a user in the "docker" group (for example `sudo usermod -aG docker "$USER"`, then log in again) or rerun it with sudo.';

/** One-line explanation of a Docker socket permission failure. */
export function formatDockerSocketPermissionError(text) {
  const detail = firstErrorLine(text) || 'permission denied while trying to connect to the Docker socket';
  return `Docker socket access denied: ${detail}. ${DOCKER_SOCKET_PERMISSION_HINT}`;
}

/** stderr (or the message) of a failed `execFileSync` call. */
export function execErrorText(error) {
  const stderr = error?.stderr ? String(error.stderr).trim() : '';
  return stderr || String(error?.message || error || '');
}

/**
 * Check that the Docker daemon is reachable before acting on containers.
 *
 * @param {object} [deps]
 * @param {Function} [deps.exec] - execFileSync-compatible runner
 * @returns {{ok: boolean, permissionDenied: boolean, error: string|null}}
 */
export function probeDockerAccess({ exec = execFileSync } = {}) {
  try {
    exec('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
    return { ok: true, permissionDenied: false, error: null };
  } catch (error) {
    const text = execErrorText(error);
    if (isDockerSocketPermissionError(text)) return { ok: false, permissionDenied: true, error: formatDockerSocketPermissionError(text) };
    return { ok: false, permissionDenied: false, error: `Docker is not reachable: ${firstErrorLine(text) || 'unknown error'}` };
  }
}
