import { setTimeout as delay } from 'node:timers/promises';

/** Distinguish a missing/broken image client from a starting nested daemon.
 * Exec/daemon output can contain environment-dependent details; keep it private.
 */
export async function waitForPackagedDockerDaemon({ docker, name, variant, retryDelayMs = 500 }) {
  try {
    const result = await docker(['exec', name, 'docker', '--version'], 5000);
    if (!/^Docker version \d+\.\d+\.\d+\b/.test(result?.stdout?.trim())) throw new Error('Missing Docker client version');
  } catch {
    throw new Error(`${variant} image has no working Docker client; daemon verification cannot start.`);
  }
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    let result;
    try {
      result = await docker(['exec', name, 'docker', 'info', '--format', '{{.ServerVersion}}'], 5000);
    } catch {
      await delay(retryDelayMs);
      continue;
    }
    if (!/^\d+\.\d+\.\d+(?:[-+~.][\w.+~-]+)?$/.test(result?.stdout?.trim())) throw new Error(`${variant} Docker daemon returned an invalid server version.`);
    return;
  }
  throw new Error(`${variant} Docker client works but its daemon did not become ready.`);
}
