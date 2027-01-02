// An in-place restart registers the successor before retiring its parent.
// Keep both records for monitoring and control, but publish a single execution.
export function executionView(sessions) {
  const view = [];
  const docker = new Map();
  for (const session of sessions) {
    const { sessionName, sessionInfo: info = {} } = session;
    if (info.isolationBackend !== 'docker' || !info.executionUuid) {
      view.push(session);
      continue;
    }
    const entries = docker.get(info.executionUuid) ?? [];
    const name = info.dockerContainerName || info.containerName || info.sessionId || sessionName;
    const id = info.observedContainerId;
    const match = entries.find(entry => (entry.id && id ? entry.id === id : entry.name === name));
    if (!match) {
      entries.push({ name, id, index: view.length });
      docker.set(info.executionUuid, entries);
      view.push(session);
      continue;
    }
    match.id ||= id;
    const previous = view[match.index];
    const prior = previous.sessionInfo;
    if (info.killRecoveryOfSession === previous.sessionName || prior.killRecoverySessionId === sessionName || (Date.parse(info.killRecoveryStartedAt) || 0) > (Date.parse(prior.killRecoveryStartedAt) || 0)) view[match.index] = session;
  }
  return view;
}
