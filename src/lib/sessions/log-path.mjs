import path from 'node:path';

export const START_COMMAND_LOG_ROOT = '/tmp/start-command/logs';
export const isSessionFileId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(value);

// Keep the collector and Telegram /log on the same start-command layout.
export const resolveSessionConsoleLogPath = ({ sessionId, backend = 'docker' }) => {
  if (!isSessionFileId(sessionId) || (backend && !isSessionFileId(backend))) return null;
  return backend ? path.join(START_COMMAND_LOG_ROOT, 'isolation', backend, `${sessionId}.log`) : path.join(START_COMMAND_LOG_ROOT, 'direct', `${sessionId}.log`);
};
