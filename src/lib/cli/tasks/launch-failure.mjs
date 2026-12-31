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
  if (gatedStartup(attempt.startup)) return 'startup-gate';
  if (attempt.status !== 'launch-failed') return;
  const reason = String(attempt.exitReason ?? '');
  if (attempt.startup?.stage === 'sqlite-fork' || /Stage sqlite-fork |Shared tool storage preparation|stage=(?:storage|solve-lock)/i.test(reason)) return 'storage-preparation';
  if (/global Git config|start gate|startup release|Stage gate \(/i.test(reason)) return 'startup-gate';
  return /Docker mount backing/i.test(reason) ? 'docker-mount-backing' : /router/i.test(reason) ? 'router-sidecar-launch' : 'launch-failed';
}

// Only these labels can cross from a launch exception or old session journal
// into manager output. Never copy a path, Docker stderr or provider response.
const stages = new Set('copy projection native-auth tool-data history codex-state operator-auth rollout-aliases sqlite-fork storage solve-lock provider-projection mounts launcher-exit detached-return container-observed gate-accepted readiness git-config provider-config disk-baseline limits formal-network router-network networks gate release cleanup'.split(' '));
const operations = new Set('open read write close fsync stat lstat fstat mkdir copyfile realpath readlink rename unlink symlink access chmod chown readdir rmdir link'.split(' '));
export const startupCode = code => (typeof code === 'string' && /^(?:E(?:CANCELED|AGAIN|BUSY|IO|STALE|TIMEDOUT|ACCES|PERM|NOENT|NOSPC|DQUOT|INVAL|LOOP|NOTDIR|ROFS|EXIST|MFILE|NFILE|NOMEM|ISDIR|XDEV|NOTSUP|PIPE)|INVALID_GIT_CONFIG|UNSAFE_STORAGE|SQLITE_(?:BUSY|LOCKED|READONLY|IOERR|CORRUPT|FULL|CANTOPEN|NOTADB|WORKER_FAILED|INVALID_INPUT|HISTORY_CONFLICT|ORPHANED_SIDECAR)|MOUNT_BACKING|PROVIDER_CONFIG|DOCKER_EXIT_\d{1,3})$/.test(code) ? code : 'UNKNOWN');

export const startupSyscall = value => (operations.has(value) ? value : undefined);

export function historyEvidence(value) {
  if (value?.lock !== 'history.lock' || !['cancelled', 'unsupported', 'unsafe', 'contention', 'storage', 'maintenance', 'corrupt'].includes(value.category)) return {};
  const { queueMs, elapsedMs } = value;
  if (!Number.isSafeInteger(queueMs) || queueMs < 0 || !Number.isSafeInteger(elapsedMs) || elapsedMs < queueMs) return {};
  return { lock: value.lock, category: value.category, queueMs, elapsedMs };
}
export function historyDiagnosis(value) {
  const { lock, category, queueMs, elapsedMs } = historyEvidence(value);
  const advice = category === 'unsupported' ? ' Run the launcher inside Linux with flock in /usr/bin or /bin.' : category === 'unsafe' ? ' Use a canonical, non-symlink storage path.' : '';
  return lock ? 'Codex SQLite history.lock ' + category + ' queueMs=' + queueMs + ' elapsedMs=' + elapsedMs + '.' + advice : '';
}

function observation(value) {
  if (!stages.has(value?.stage)) return;
  return { stage: value.stage, code: startupCode(value.code), ...(value.stage === 'sqlite-fork' && historyEvidence(value)), ...(operations.has(value.syscall) && { syscall: value.syscall }) };
}

export function startupEvidence(value) {
  const failure = observation(value);
  const prior = observation(value?.prior);
  const timings = [];
  for (const sample of Array.isArray(value?.timings) ? value.timings.slice(0, 32) : []) {
    if (stages.has(sample?.stage) && Number.isSafeInteger(sample.elapsedMs) && Number.isSafeInteger(sample.durationMs) && sample.durationMs >= 0 && sample.durationMs <= sample.elapsedMs) timings.push({ stage: sample.stage, elapsedMs: sample.elapsedMs, durationMs: sample.durationMs });
  }
  if (!failure && !timings.length) return;
  const gate = failure?.stage === 'gate' && value.wrapperExit === 124 ? { wrapperExit: 124 } : {};
  if (gate.wrapperExit && prior?.stage === 'git-config' && Number.isSafeInteger(value.copyAfterExitMs) && value.copyAfterExitMs >= 0) gate.copyAfterExitMs = value.copyAfterExitMs;
  return { ...failure, ...gate, ...(failure && { cleanup: value.cleanup === 'verified' ? 'verified' : 'unconfirmed', retryable: value.retryable === true }), ...(prior && { prior }), ...(timings.length && { timings }) };
}

export function failedLaunchDetails(result, reason) {
  const startup = startupEvidence({ ...result?.preparation, timings: result?.startupTimings });
  return { reason, ...(result?.executionUuid && { executionUuid: result.executionUuid }), ...(Number.isInteger(result?.exitCode) && { exitCode: result.exitCode }), ...(startup && { startup }) };
}

export function startupFromJournal(event) {
  const structured = startupEvidence(event.startup);
  if (structured?.stage) return structured;
  const match = /Stage ([a-z-]+) \(([A-Z0-9_]+)\)(?:, cleanup (verified|unconfirmed), retryable (true|false))?/.exec(event.reason || '');
  const legacy = /global Git config could not be copied/i.test(event.reason) ? 'git-config' : undefined;
  const wait = /Codex SQLite history\.lock ([a-z]+) queueMs=(\d{1,16}) elapsedMs=(\d{1,16})\./.exec(event.reason || '');
  return { ...structured, ...observation({ stage: match?.[1] ?? legacy, code: match?.[2], lock: 'history.lock', category: wait?.[1], queueMs: Number(wait?.[2]), elapsedMs: Number(wait?.[3]) }), ...(match?.[3] && { cleanup: match[3], retryable: match[4] === 'true' }) };
}

export const gatedStartup = startup => ['readiness', 'git-config', 'provider-config', 'disk-baseline', 'limits', 'formal-network', 'router-network', 'gate', 'release'].includes(startup?.stage);

export function gateDiagnosis(startup, exitCode) {
  const gate = startupEvidence(startup);
  if (gate?.stage !== 'gate' || (exitCode ?? gate.wrapperExit) !== 124) return;
  const delay = gate.copyAfterExitMs;
  const copy = delay >= 1000 ? ' The launcher attempted to copy Git configuration about ' + Math.round(delay / 1000) + ' seconds after the container exited.' : '';
  return 'The solver never started. The container exited 124 while waiting for startup release.' + copy + ' The reason for the launch delay is unknown.';
}
