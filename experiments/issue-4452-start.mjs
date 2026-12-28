// Run with Bun against an unpacked start-command, before and after applying
// apply-start-command-fixes.sh. A stale same-name container lacks our labels.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';

const dir = mkdtempSync(join(tmpdir(), 'start-probe-'));
try {
  process.env.START_DOCKER_BIN = join(dir, 'docker');
  process.env.PATH = dir + ':' + process.env.PATH;
  writeFileSync(process.env.START_DOCKER_BIN, "#!/bin/sh\necho 'false 137 true 2026-12-01T00:00:01Z 2026-12-01T00:00:02Z exited false'\n", { mode: 0o700 });
  const { resolveDetachedStatus } = await import(pathToFileURL(resolve(process.argv[2], 'src/lib/status-formatter.js')).href);
  const observed = resolveDetachedStatus({ status: 'executing', startTime: '2026-12-01T00:00:00Z', options: { isolated: 'docker', isolationMode: 'detached', sessionName: 'test', launchPending: true } }, '');
  console.log({ status: observed.status, exitCode: observed.exitCode });
  assert.equal(observed.status, 'executing');
  assert.equal(observed.exitCode, undefined);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
