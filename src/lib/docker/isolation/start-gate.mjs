import { shellQuote } from '../../runtime/shell-command.mjs';
import { CONTAINER_LEGACY_GIT_CONFIG } from './git-config.mjs';

// Docker-only start gate used to capture the container writable-layer baseline before the task command begins cloning or generating files. Unlimited tasks retain a timeout fallback so a parent exit cannot strand them. Resource-limited tasks fail closed and require an explicit release: a timeout could otherwise start user code after limit enforcement and container cleanup both failed.
const DOCKER_START_GATE_WAIT_TENTHS = 300;
export function buildDockerStartGatePath(sessionId) {
  return sessionId ? `/tmp/hive-mind-disk-baseline-${sessionId}` : null;
}
export function buildDockerStartGatedCommand(taskCommand, sessionId, { failClosed = false, globalGitConfig = null } = {}) {
  const gitStartup = globalGitConfig ? `rm -f -- ${shellQuote(CONTAINER_LEGACY_GIT_CONFIG)} && (test -e ${shellQuote(globalGitConfig)} || (umask 077 && touch ${shellQuote(globalGitConfig)})) && ` : '';
  const launch = `${gitStartup}exec ${taskCommand}`;
  const gatePath = buildDockerStartGatePath(sessionId);
  if (!gatePath) return launch;
  const requireGate = failClosed ? '[ -e "$gate" ] || exit 124; ' : '';
  return `gate=${shellQuote(gatePath)}; trap 'exit 143' TERM HUP; trap 'exit 130' INT; i=0; while [ ! -e "$gate" ] && [ "$i" -lt ${DOCKER_START_GATE_WAIT_TENTHS} ]; do i=$((i+1)); sleep 0.1; done; ${requireGate}rm -f "$gate"; ${launch}`;
}
