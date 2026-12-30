// Loaded in the manager fixture and its subprocesses. Avoid depending on the
// runner's current file cache or a concurrent job's memory use.
import fs from 'node:fs';
import process from 'node:process';
import { syncBuiltinESMExports } from 'node:module';

export function installMemoryFixture() {
  const original = fs.readFileSync;
  fs.readFileSync = function (path, ...args) {
    if (path === '/proc/meminfo') return 'MemAvailable: 1048576 kB\n';
    if (path === '/proc/self/cgroup') return '0::/\n';
    if (path === '/sys/fs/cgroup/memory.max') return '536870912\n';
    if (path === '/sys/fs/cgroup/memory.current') return '268435456\n';
    return original.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  return () => {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  };
}

if (process.env.AUTO_FIX_FIXTURE) installMemoryFixture();
