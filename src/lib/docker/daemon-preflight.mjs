import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const DOCKER_DAEMON_CHECK_TIMEOUT_MS = 5_000;

/** Ask the server through the same Docker CLI environment used for mounts. */
export async function checkDockerDaemonReachability(env) {
  try {
    const { stdout } = await execute('docker', ['version', '--format', '{{.Server.Version}}'], { env, timeout: DOCKER_DAEMON_CHECK_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 });
    if (!/^v?\d+\.\d+(?:[.\-+][\w.+-]+)?$/u.test(stdout.trim())) return 'Docker daemon returned no usable server version. Run docker version as the bot user.';
    return null;
  } catch (error) {
    return dockerFailure(error);
  }
}

function dockerFailure(error, command = 'docker version') {
  if (error.code === 'ENOENT') return 'Docker CLI was not found. Install Docker in the bot environment or use the hive-mind-dind image with its entrypoint.';
  if (error.killed && error.signal === 'SIGKILL') return 'Docker daemon reachability check timed out. Check the configured Docker endpoint and make sure the daemon is running.';

  // Normalize known errors. Raw CLI output can include private endpoints,
  // certificate paths or credential-bearing URLs from Docker configuration.
  const diagnostic = error.stderr || '';
  const defaultSocket = /unix:\/\/\/var\/run\/docker\.sock(?:[\s"'.,;]|$)/u.test(diagnostic);
  if (/permission denied/iu.test(diagnostic)) {
    return `Permission denied while connecting to the Docker daemon${defaultSocket ? ' at unix:///var/run/docker.sock' : ''}. Grant the bot user access to the configured Docker endpoint.`;
  }
  if (/cannot connect to the docker daemon|failed to connect to the docker api|error during connect|connection refused/iu.test(diagnostic)) {
    if (defaultSocket) {
      return 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Start Docker and, for a plain bot container, mount the host socket (-v /var/run/docker.sock:/var/run/docker.sock) or use the hive-mind-dind image with its entrypoint.';
    }
    return 'Cannot connect to the configured Docker daemon. Check DOCKER_HOST and the selected Docker context, and make sure the daemon is running.';
  }
  return 'Docker daemon preflight failed. Run ' + command + ' as the bot user to diagnose the configured Docker endpoint.';
}

// start-command 1.2.2 collapses every docker info failure into "not running"
// (link-foundation/start#318). Only repeat the read, never the launch.
export async function checkDockerLauncher(env, { execute: run = execute, signal, delay = sleep, warn = console.warn } = {}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    signal?.throwIfAborted();
    try {
      const { stdout } = await run('docker', ['info'], { env, signal, timeout: DOCKER_DAEMON_CHECK_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
      if (!/^[ \t]*Server Version:[ \t]+v?\d+\.\d+(?:[.\-+][\w.+-]+)?[ \t]*$/mu.test(stdout)) return 'Docker info returned no usable server version. Inspect the configured Docker endpoint.';
      return null;
    } catch (error) {
      signal?.throwIfAborted();
      const message = dockerFailure(error, 'docker info');
      const transient = (error.killed && error.signal === 'SIGKILL') || /connection refused|cannot connect to the docker daemon|connection reset|timed out/iu.test(error.stderr ?? '');
      if (attempt === 2 || !transient || /permission denied/iu.test(error.stderr ?? '')) return message;
      warn('Docker info attempt 1 failed. ' + message + ' Retrying the read once.');
      await delay(500, undefined, { signal });
    }
  }
}

export async function diagnoseLauncherProbe(result, env, signal) {
  if (signal?.aborted || !/Docker is installed but not running/.test(result?.error + ' ' + result?.output)) return null;
  const diagnosis = await checkDockerLauncher(env, { signal }).catch(error => {
    if (signal?.aborted) return 'Docker startup cancelled.';
    throw error;
  });
  return 'The launcher could not verify Docker readiness. ' + (diagnosis ?? 'Docker info now responds. Inspect the execution before retrying.');
}
