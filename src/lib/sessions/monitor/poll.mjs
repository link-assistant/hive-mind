import { observeWork } from '../../runtime/probe-deadline.mjs';

// Polling and post-delivery maintenance share the session latch. Return
// the first failure only after all workers drain so the caller can still
// finish the CPU sample and process pending receipts.
export async function pollSessions({ sessions, activeSessions, sessionsInFlight, dockerControlsInFlight, check }) {
  // A slow upload or notification must not serialize unrelated sessions.
  // Keep a bounded number of workers per pass and wait for every worker,
  // including after a failed probe. Overlapping ticks share the same latch.
  const remaining = sessions.values();
  // Post-delivery maintenance keeps its session latch, but yields its
  // polling slot. Drain it before the tick (and graceful shutdown) ends.
  const maintenance = [Promise.resolve(), Promise.resolve(), Promise.resolve()];
  let nextWorker = 0;
  let failure;
  async function poll() {
    for (const entry of remaining) {
      // Issue #2408: the monitor ticks every 30 s whether or not the previous
      // tick has finished, and a completion (pull request lookup, log upload,
      // recovery launch, Telegram edit) takes minutes. Overlapping ticks used to
      // run the same completion three and six times over: every copy uploaded the
      // log and posted a notice, and the later copies — finding the recovery
      // budget already spent — overwrote "recovering" with "❌ failed".
      // This pass may have waited on another session while a newer poll
      // finalized, replaced or resumed the current item.
      if (activeSessions.get(entry.sessionName) !== entry.sessionInfo) continue;
      if (sessionsInFlight.has(entry.sessionName) || dockerControlsInFlight.has(entry.sessionName)) {
        // Monitor age is reported by the heartbeat. Overlap alone is expected.
        continue;
      }
      sessionsInFlight.add(entry.sessionName);
      const finish = observeWork('monitor', entry.sessionName);
      const release = error => {
        if (error) failure ??= error;
        finish(error ? 'error' : undefined);
        sessionsInFlight.delete(entry.sessionName);
      };
      try {
        const work = await check(entry);
        if (typeof work === 'function') {
          const index = nextWorker++ % maintenance.length;
          maintenance[index] = maintenance[index].then(work).then(() => release(), release);
        } else release();
      } catch (error) {
        release(error);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, sessions.length) }, poll));
  await Promise.all(maintenance);
  return failure;
}
