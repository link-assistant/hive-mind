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

export function superviseController({ version, getHealth, busy, instanceState, sessionStore, getActiveSessions, stopBot, shuttingDown }) {
  const health = () => {
    if (process.connected && !shuttingDown()) process.send({ type: 'health', version, ...getHealth() });
  };
  health();
  setInterval(health, 2000).unref();
  process.on('message', async message => {
    if (message !== 'handover') return;
    if (!(await checkpointHandover({ busy, instanceState, sessionStore, getActiveSessions })) || busy()) {
      if (process.connected) process.send({ type: 'busy' });
      return;
    }
    void stopBot('SIGTERM').finally(() => {
      if (process.connected) process.disconnect();
    });
  });
  process.once('disconnect', () => {
    if (!shuttingDown()) void stopBot('SIGTERM');
  });
}
