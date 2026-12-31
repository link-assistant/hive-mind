import process from 'node:process';
import console from 'node:console';
/** Offline negative control for the published start-command Docker probe.
 * Usage: node experiments/issue-4461/start-docker-probe.mjs /path/to/start-command
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
const dir = await mkdtemp(join(tmpdir(), 'docker-probe-'));
try {
  const path = resolve(process.argv[2]);
  const pkg = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'start-command');
  await writeFile(
    join(dir, 'docker'),
    `#!/bin/sh
echo "$1" >> "$HOME/calls"
case "$1" in
  info) echo 'permission denied connecting to Docker socket' >&2;exit 1;;
  --version|version) echo 'Docker version 27.0.0';;
  *) exit 2;;
esac
`,
    { mode: 0o700 }
  );
  const env = { PATH: dir + ':' + process.env.PATH, HOME: dir, START_TEMP_ROOT: dir, START_APP_FOLDER: join(dir, 'state') };
  const outcome = await promisify(execFile)('bun', [join(path, pkg.bin.start), '--isolated', 'docker', '--image', 'alpine:3.23', '--shell', 'sh', '--detached', '--keep-container', '--', 'true'], { cwd: dir, env }).catch(error => error);
  const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n');
  assert.ok(calls.includes('info'));
  assert.ok(!calls.includes('run') && !calls.includes('create'));
  assert.equal(outcome.code, 1);
  console.log('start-command', pkg.version, 'docker info denied before container creation.', outcome.stderr.trim());
  assert.match(outcome.stderr, /Docker is installed but not running/);
} finally {
  await rm(dir, { recursive: true, force: true });
}
