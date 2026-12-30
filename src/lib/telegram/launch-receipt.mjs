export const unconfirmedLaunch = 'Launch unconfirmed. Check /queue and the worker before retrying.';

function validName(name) {
  return typeof name === 'string' && name !== 'unknown' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
}

// The isolation runner accepts a caller-assigned identity. Its stdout can
// include arbitrary child output, so never infer a second identity from it.
export function matchesIsolationLaunch(result, expected) {
  return validName(expected) && typeof result?.success === 'boolean' && (result.sessionId === undefined || result.sessionId === expected);
}

export function launchSession(result, command) {
  if (result?.success !== true) return null;
  if (result.sessionId !== undefined) return validName(result.sessionId) ? result.sessionId : null;
  if (typeof result.output !== 'string' || result.isolationBackend) return null;
  const names = new Set();
  for (const line of result.output.split(/\r?\n/)) {
    // 'Creating screen session' is printed before the launch can fail.
    const match = /^(?:Started (\S+) in detached screen session:|(?:Started )?session:|(?:To attach (?:to this|and view the) session, run: )?screen -R) (\S+)$/i.exec(line.trim());
    if (!match) continue;
    if ((match[1] && match[1] !== command) || !validName(match[2])) return null;
    names.add(match[2]);
  }
  return names.size === 1 ? names.values().next().value : null;
}

// A rejected runner may have lost the response after starting work. Leave
// the launch pending so the monitor and intake journal can reconcile it.
export async function observeLaunch(start, verbose) {
  try {
    return await start();
  } catch (error) {
    if (verbose) console.error('[telegram-bot] Launch unconfirmed', error?.name);
    return null;
  }
}
