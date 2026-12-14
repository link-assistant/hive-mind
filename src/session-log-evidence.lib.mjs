const dockerTimestamp = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z +/;
const solverPrefix = /^(?:\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] +)?(?:\[(INFO|WARNING|WARN|ERROR|STDOUT|STDERR)\] +)?/;
const interruptMarker = /^(?:⚠️\s+)?Session interrupted by user \((CTRL\+C|SIGINT|SIGTERM)\)$/u;

/** Recover the original content and stream from a line in a Docker or solve log. */
export function readSessionLogLine(line) {
  const content = line.replace(dockerTimestamp, '');
  const [prefix, stream] = solverPrefix.exec(content);
  return { stream, message: content.slice(prefix.length).trimEnd() };
}

export function findSessionInterruptMarker(text = '') {
  for (const raw of String(text || '').split('\n')) {
    const { message, stream } = readSessionLogLine(raw);
    if (stream !== 'STDOUT' && stream !== 'STDERR' && interruptMarker.test(message.trimStart())) return message.trimStart();
  }
  return null;
}

export const isRequestedStopReason = reason => /^stopped by request(?:\s*\(SIG(?:INT|TERM|KILL)\))?$/i.test(String(reason || '').trim());
