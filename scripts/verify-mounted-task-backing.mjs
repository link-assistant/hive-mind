// Runs inside a packaged root image. Only disposable synthetic state is mounted.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const entry = await fs.realpath(process.argv[2]);
const { buildDockerIsolationStartArgs, prepareDockerIsolationHostPaths, resolveDockerIsolationMountSources } = await import(pathToFileURL(path.join(path.dirname(entry), 'isolation-runner.lib.mjs')));
const image = process.env.HIVE_MOUNT_TEST_IMAGE;
const expectedHome = process.env.HIVE_MOUNT_TEST_EXPECTED_HOME;
const fixture = process.env.HIVE_MOUNT_TEST_FIXTURE || '/mount-fixture';
assert.ok(image && expectedHome, 'the packaged-image gate requires an explicit fixture and image');
const env = { PATH: process.env.PATH, DOCKER_HOST: 'unix:///var/run/docker.sock', HIVE_MIND_DOCKER_ISOLATION_IMAGE: image };
const homeDir = path.join(fixture, 'home');
const credential = path.join(homeDir, '.codex/auth.json');
const options = { homeDir, tool: 'codex', sessionId: 'mount-contract-check', env, resolveMountSources: resolveDockerIsolationMountSources };
await fs.writeFile(credential, '{"synthetic":"canonical"}', { mode: 0o600, flag: 'wx' });
await prepareDockerIsolationHostPaths(options);
const directories = ['sessions', 'archived_sessions', 'thread-writer-locks', 'rollout-migrations'];
const state = ['codex-sqlite', 'codex-audit/mount-contract-check'];
const getMounts = async useRouter => {
  const args = await buildDockerIsolationStartArgs('solve', [], { ...options, useRouter, ...(useRouter ? { routerToken: 'synthetic-tasks-only' } : {}) });
  const mounts = args.flatMap((arg, index) => (arg === '--volume' ? [{ source: args[index + 1].split(':')[0], target: args[index + 1].split(':')[1] }] : []));
  assert.ok(args.includes('CODEX_SQLITE_HOME=/home/box/.hive-mind/codex-sqlite'));
  assert.ok(!mounts.some(mount => mount.target === '/home/box/.codex/auth.json' || mount.target === '/home/box/.codex' || mount.target === '/home/box/.agents'));
  assert.equal(
    mounts.some(mount => mount.target === '/home/box/.hive-mind/codex-auth'),
    !useRouter
  );
  const entries = [...directories.map(name => ['.codex', name]), ...state.map(name => ['.hive-mind', name])];
  if (!useRouter) entries.push(['.hive-mind', 'codex-auth']);
  return entries.flatMap(([parent, name]) => {
    const mount = mounts.find(entry => entry.target === `/home/box/${parent}/${name}`);
    assert.equal(mount?.source, path.join(expectedHome, parent, name));
    return ['--mount', `type=bind,source=${mount.source},target=/probe/${path.basename(name)}`];
  });
};
const names = [0, 1].map(() => `hive-mount-contract-${randomUUID()}`);
const docker = args => execute('docker', args, { env, maxBuffer: 128 * 1024, signal: AbortSignal.timeout(60_000) });
try {
  const results = await Promise.allSettled(names.map(async (name, index) => docker(['run', '--rm', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '32', '--user', `${process.getuid()}:${process.getgid()}`, '--env', 'NODE_OPTIONS=', '--entrypoint', 'node', ...(await getMounts(index === 1)), image, '--max-old-space-size=64', '-e', 'const fs=require("node:fs");const id=process.argv[1];const auth="/probe/codex-auth/auth.json";if(id==="0"?JSON.parse(fs.readFileSync(auth)).synthetic!=="canonical":fs.existsSync(auth))process.exit(1);for(const name of JSON.parse(process.argv[2]))fs.writeFileSync("/probe/"+name+"/task-"+id,"persisted");', String(index), JSON.stringify([...directories, 'codex-sqlite', 'mount-contract-check'])])));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  for (const directory of directories) for (const index of [0, 1]) assert.equal(await fs.readFile(path.join(fixture, `home/.codex/${directory}/task-${index}`), 'utf8'), 'persisted');
  for (const directory of state) for (const index of [0, 1]) assert.equal(await fs.readFile(path.join(homeDir, '.hive-mind', directory, `task-${index}`), 'utf8'), 'persisted');
  assert.ok((await fs.lstat(credential)).isSymbolicLink());
  assert.equal(await fs.readFile(credential, 'utf8'), '{"synthetic":"canonical"}');
  console.log('Installed-package mount backing verified for direct and routed tasks.');
} finally {
  await Promise.all(names.map(name => docker(['rm', '-f', name]).catch(() => {})));
  await fs.rm(credential, { force: true });
  await fs.rm(path.join(homeDir, '.hive-mind'), { recursive: true, force: true });
}
