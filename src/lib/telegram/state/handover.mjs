// Only transfer work with a durable identity. Bare Screen sessions have no
// start-command record to distinguish a completed worker from a reused name.
export async function checkpointHandover({ busy, instanceState, sessionStore, getActiveSessions }) {
  if (busy()) return false;
  try {
    if (!(await instanceState.tick({ force: true }))?.state) return false;
    await sessionStore.flush();
    const entries = await sessionStore.load({ strict: true });
    const saved = new Map(entries.map(({ sessionName, sessionInfo }) => [sessionName, sessionInfo]));
    const active = getActiveSessions();
    return (
      !busy() &&
      instanceState.checkpointCurrent() &&
      saved.size === active.length &&
      active.every(({ sessionName, sessionInfo: info }) => {
        const record = saved.get(sessionName);
        return info.isolationBackend && info.sessionId && record?.isolationBackend === info.isolationBackend && record.sessionId === info.sessionId && record.executionUuid === info.executionUuid;
      })
    );
  } catch {
    return false;
  }
}
