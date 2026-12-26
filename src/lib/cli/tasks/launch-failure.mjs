export const taskUuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

// start-command writes one JSON warning to stderr, sometimes after diagnostics.
// Only these fields and known messages may cross the incident publication boundary.
export function persistenceWarning(reason) {
  if (typeof reason !== 'string' || !reason.includes('LAUNCH_PERSISTENCE_FAILED')) return;
  for (const line of reason.split('\n')) {
    try {
      const { code, uuid, containerName, running, error } = JSON.parse(line);
      if (code !== 'LAUNCH_PERSISTENCE_FAILED') continue;
      return {
        code,
        ...(typeof uuid === 'string' && taskUuidPattern.test(uuid) && { uuid }),
        ...(typeof containerName === 'string' && taskUuidPattern.test(containerName) && { containerName }),
        ...(typeof running === 'boolean' && { running }),
        ...(error === 'Failed to acquire lock for database write' && { error }),
      };
    } catch {
      // Ignore unrelated stderr lines.
    }
  }
}

export function launchSignature(attempt) {
  if (persistenceWarning(attempt.exitReason)) return 'launch-persistence-failed';
  if (attempt.status !== 'launch-failed') return;
  const reason = String(attempt.exitReason ?? '');
  if (/Shared tool storage preparation|stage=(?:storage|solve-lock)/i.test(reason)) return 'storage-preparation';
  if (/global Git config|start gate/i.test(reason)) return 'startup-gate';
  return /Docker mount backing/i.test(reason) ? 'docker-mount-backing' : /router/i.test(reason) ? 'router-sidecar-launch' : 'launch-failed';
}
