// The task control job has already pulled Alpine. No provider or user data.
import console from 'node:console';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDockerIsolationAuthMounts, prepareDockerIsolationHostPaths, codexTaskStorage } from '../src/lib/docker/isolation/mounts.mjs';
import { privateAttempt } from '../src/codex-state/private.mjs';
import { codexStatePaths } from '../src/codex-state/shared.mjs';
import { mergeTaskDatabases } from '../src/codex-state/forks.mjs';
const homeDir = await mkdtemp(join(tmpdir(), 'private-docker-'));
const { sqlite } = codexStatePaths(homeDir);
const env = { HIVE_MIND_CODEX_SQLITE_MODE: 'changes' };
try {
  const global = join(homeDir, '.codex', 'sessions');
  await mkdir(global, { recursive: true });
  await writeFile(join(global, 'sentinel'), 'host');
  for (const owner of [1, 2]) {
    const sessionId = 'attempt-' + owner;
    const options = { homeDir, owner, sessionId, env, tool: 'codex', useRouter: true, ghRouted: true, gitConfig: {} };
    await prepareDockerIsolationHostPaths(options);
    const mounts = await getDockerIsolationAuthMounts(options);
    const { audit } = codexTaskStorage(options);
    const args = mounts.flatMap(({ source, target }) => ['--mount', 'type=bind,source=' + source + ',target=' + target]);
    const script = `set -eu
 cd /home/box/.codex
 for d in sessions archived_sessions thread-writer-locks rollout-migrations .hive-mind-sqlite; do test -d "$d"; test -z "$(ls -A "$d")"; done
 test ! -e .hive-mind-sqlite-archive
 test ! -e .hive-mind-sqlite-forks
 test ! -e .hive-mind-audit/attempt-$((3-$1))
 echo "$1" > sessions/marker
 echo "$1" > "$2/artifact"
 for i in 1 2 3 4 5; do sh -c 'sleep 0.05 &' ; done
 sleep 1
 ! grep -q '^State:.*Z' /proc/[0-9]*/status`;
    await promisify(execFile)('docker', ['run', '--rm', '--init', '--network=none', '--memory=64m', '--pids-limit=32', ...args, 'alpine:3.23', 'sh', '-c', script, 'check', String(owner), audit.target]);
    const { archive } = await privateAttempt(sqlite, sessionId, owner);
    assert.ok(await mergeTaskDatabases({ sqlite, sessionId }));
    const { digest } = JSON.parse(await readFile(join(archive, 'receipt.json')));
    for (const path of ['sessions/marker', 'output/artifact']) assert.equal(await readFile(join(archive, digest, path), 'utf8'), owner + '\n');
  }
  assert.equal(await readFile(join(global, 'sentinel'), 'utf8'), 'host');
  console.log('Verified two private Docker tasks, reaping and archive readback.');
} finally {
  await rm(homeDir, { recursive: true, force: true });
}
