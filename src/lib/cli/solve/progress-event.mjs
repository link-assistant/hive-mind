import { checkoutPhases } from './checkout-progress.mjs';
export const SOLVE_PROGRESS_MARKER = '[HIVE-MIND SOLVE]';

/**
 * Phases of a `/solve` session after it started:
 *  - `executing`: the AI tool runs (the only phase shown as `⏳ Executing...`);
 *  - `uploading-log`: a session log is sanitized and uploaded;
 *  - `watch`: the AI finished; the pull request is monitored until mergeable;
 *  - `finished`: monitoring ended with a decision (`decision`, `reason`).
 */
export const SOLVE_PROGRESS_PHASES = Object.freeze([...checkoutPhases, 'unknown', 'awaiting-log', 'waiting-limits', 'verifying', 'resuming', 'sleeping', 'executing', 'uploading-log', 'watch', 'finished']);

/** The latest valid `/solve` progress event in `logText`, or `null`. */
export function parseSolveProgressEvent(logText) {
  // Two detached followers may flush older events after newer ones.
  let latest = null;
  const lines = String(logText || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z +)?(?:\[[^\]]*\] )*\[HIVE-MIND SOLVE\] (\{.*\})\r?$/.exec(lines[i]);
    if (!match) continue;
    try {
      const event = JSON.parse(match[1]);
      if (!event || !SOLVE_PROGRESS_PHASES.includes(event.phase)) continue;
      if (!latest || (Date.parse(event.at) || 0) > (Date.parse(latest.at) || 0)) latest = event;
    } catch {
      // Tool output may quote or truncate markers.
    }
  }
  return latest;
}
