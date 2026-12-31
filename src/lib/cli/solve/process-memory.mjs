import fs from 'node:fs/promises';

// Only status, never cmdline or environ. Keep five rows, even on busy hosts.
// Processes can go away between readdir and the status read.
export async function topProcesses(io = fs) {
  const top = [];
  const names = await io.readdir('/proc').catch(() => []);
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const status = await io.readFile('/proc/' + name + '/status', 'utf8').catch(() => '');
    const rssKiB = Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1]);
    const comm = /^Name:\s+([\w.+-]{1,15})$/m.exec(status)?.[1];
    if (!comm || !rssKiB) continue;
    top.push({ name: comm, pid: Number(name), rssKiB });
    top.sort((left, right) => right.rssKiB - left.rssKiB);
    if (top.length > 5) top.pop();
  }
  return top;
}

export const describeProcesses = rows => rows?.map(row => row.name + ' (pid ' + row.pid + ', ' + row.rssKiB + ' KiB)').join(', ');

// Keep the last *live* reading. After waitpid the victim's memory has
// already been released. A slow read must never enqueue another sample.
export function monitorProcessMemory({ read, processes = topProcesses, log }) {
  let last = null;
  let pending;
  let stopped = false;
  function poll() {
    if (pending || stopped) return;
    pending = Promise.all([read(), processes()])
      .then(async ([memory, rows]) => {
        if (stopped || !memory) return;
        last = { ...memory, topProcesses: rows, at: new Date().toISOString() };
        await log('Container memory sample: ' + JSON.stringify(last), { verbose: true });
      })
      .catch(() => {
        /* Optional diagnostics must not interrupt the CLI. */
      })
      .finally(() => {
        pending = null;
      });
  }
  const timer = setInterval(poll, 15000);
  timer.unref();
  poll();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
    return last;
  };
}
