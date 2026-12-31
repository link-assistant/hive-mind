// An empty write is queued behind previous writes on a Writable. A callback
// confirms handoff to the OS only. A downstream follower can still lose it.
export function flushOutput(stream, deadlineMs = 1000) {
  return new Promise(resolve => {
    if (!stream?.writable || stream.destroyed) return resolve('closed');
    const timer = setTimeout(() => resolve('timeout'), deadlineMs);
    const done = error => {
      clearTimeout(timer);
      resolve(error ? 'error' : 'flushed');
    };
    try {
      stream.write('', done);
    } catch (error) {
      done(error);
    }
  });
}
