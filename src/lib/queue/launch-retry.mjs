// The queue and manager share this projection of a pending startup retry.
// Never expose arbitrary waiting text, paths or error messages from persisted state.
export function launchRetryReason({ launchHistory, nextAttemptAt }, now = Date.now()) {
  if (!Array.isArray(launchHistory) || !launchHistory.length || launchHistory.length > 5 || !(nextAttemptAt > now)) return undefined;
  const failure = launchHistory.at(-1);
  const deadline = new Date(nextAttemptAt);
  if (typeof failure !== 'string' || !/^[a-z-]+ \((?:EAGAIN|EBUSY|EIO|ESTALE|ETIMEDOUT|EINVAL|SQLITE_BUSY|SQLITE_LOCKED)\)$/.test(failure) || !Number.isFinite(deadline.getTime())) return undefined;
  return `${failure}. Retry ${launchHistory.length}/5 at ${deadline.toISOString()}`;
}
