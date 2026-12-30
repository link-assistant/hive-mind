// Runs inside a packaged root image. Only disposable synthetic state is mounted.
import { installedHiveSource, mountedPeers } from './lib/mounted-native-runtime.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const source = await installedHiveSource(process.argv[2]);
const { buildDockerIsolationStartArgs, prepareDockerIsolationHostPaths, resolveDockerIsolationMountSources } = await import(pathToFileURL(path.join(source, 'lib/docker/isolation/index.mjs')));
const { mergeTaskDatabases } = await import(pathToFileURL(path.join(source, 'codex-state/forks.mjs')));
const image = process.env.HIVE_MOUNT_TEST_IMAGE;
const expectedHome = process.env.HIVE_MOUNT_TEST_EXPECTED_HOME;
const fixture = process.env.HIVE_MOUNT_TEST_FIXTURE || '/mount-fixture';
assert.ok(image && expectedHome, 'the packaged-image gate requires an explicit fixture and image');
const env = { PATH: process.env.PATH, DOCKER_HOST: 'unix:///var/run/docker.sock', HIVE_MIND_DOCKER_ISOLATION_IMAGE: image };
const homeDir = path.join(fixture, 'home');
const credential = path.join(homeDir, '.codex/auth.json');
const options = { homeDir, tool: 'codex', env, resolveMountSources: resolveDockerIsolationMountSources };
await fs.writeFile(credential, '{"synthetic":"canonical"}', { mode: 0o600, flag: 'wx' });
await prepareDockerIsolationHostPaths(options);
const session = index => 'mount-contract-check-' + index;
const directories = ['sessions', 'archived_sessions', 'thread-writer-locks', 'rollout-migrations'];
const daemonAuth = path.join(expectedHome, '.codex', '.hive-mind-auth');

async function verifyMountedTask() {
  const fs = await import('node:fs');
  const { default: assert } = await import('node:assert/strict');
  const [id, names] = process.argv.slice(1);
  const auth = '/probe/.hive-mind-auth/auth.json';
  if (id === '0') {
    assert.equal(JSON.parse(fs.readFileSync(auth, 'utf8')).synthetic, 'rotated');
  } else {
    assert.equal(fs.existsSync(auth), false);
  }
  for (const name of JSON.parse(names)) fs.writeFileSync(`/probe/${name}/task-${id}`, 'persisted');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync('/probe/.hive-mind-sqlite/state_5.sqlite');
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO threads VALUES(?)').run(id);
  db.close();
}

const getMounts = async useRouter => {
  const sessionId = session(Number(useRouter));
  await prepareDockerIsolationHostPaths({ ...options, sessionId, useRouter });
  const args = await buildDockerIsolationStartArgs('solve', [], { ...options, sessionId, useRouter, ...(useRouter ? { routerToken: 'synthetic-tasks-only' } : {}) });
  const mounts = args.flatMap((arg, index) => (arg === '--volume' ? [{ source: args[index + 1].split(':')[0], target: args[index + 1].split(':')[1] }] : []));
  assert.ok(args.includes('CODEX_SQLITE_HOME=/home/box/.codex/.hive-mind-sqlite'));
  assert.ok(!mounts.some(mount => mount.target === '/home/box/.codex/auth.json' || mount.target === '/home/box/.codex' || mount.target === '/home/box/.agents'));
  assert.equal(
    mounts.some(mount => mount.target === '/home/box/.codex/.hive-mind-auth'),
    !useRouter
  );
  const entries = directories.map(name => ['.codex', name]);
  entries.push(['.codex', '.hive-mind-sqlite', `.hive-mind-sqlite-forks/${sessionId}/work`], ['.codex', '.hive-mind-audit/' + sessionId]);
  if (!useRouter) entries.push(['.codex', '.hive-mind-auth']);
  const flags = entries.flatMap(([parent, name, source = name]) => {
    const mount = mounts.find(entry => entry.target === `/home/box/${parent}/${name}`);
    assert.equal(mount?.source, path.join(expectedHome, parent, source));
    return ['--mount', `type=bind,source=${mount.source},target=/probe/${path.basename(name)}`];
  });
  return flags;
};
const names = [0, 1].map(() => `hive-mount-contract-${randomUUID()}`);
const legacyName = `hive-mount-legacy-${randomUUID()}`;
const docker = args => execute('docker', args, { env, maxBuffer: 128 * 1024, signal: AbortSignal.timeout(60_000) });
const fixtures = mountedPeers(docker);
const sandbox = ['--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '32', '--user', `${process.getuid()}:${process.getgid()}`, '--env', 'NODE_OPTIONS='];
try {
  const legacyPath = '/probe/legacy/auth.json';
  const legacyDir = path.join(homeDir, '.hive-mind', 'legacy-probe');
  await fs.mkdir(legacyDir, { recursive: true });
  await docker([
    'run',
    '--label',
    fixtures.label,
    '--detach',
    '--rm',
    '--name',
    legacyName,
    ...sandbox,
    '--mount',
    `type=bind,source=${path.join(expectedHome, '.hive-mind', 'legacy-probe')},target=/probe/legacy`,
    '--mount',
    `type=bind,source=${daemonAuth}/auth.json,target=${legacyPath}`,
    '--mount',
    `type=bind,source=${daemonAuth},target=/probe/authority,readonly`,
    '--entrypoint',
    'node',
    image,
    '--max-old-space-size=64',
    '-e',
    `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const [credential] = process.argv.slice(1);
    const readCredential = file => JSON.parse(fs.readFileSync(file, 'utf8')).synthetic;
    assert.equal(readCredential(credential), 'canonical');
    assert.equal(readCredential('/probe/authority/auth.json'), 'canonical');
    const replacement = '/probe/legacy/.auth-synthetic';
    fs.writeFileSync(replacement, '{"synthetic":"ignored"}', { mode: 0o600 });
    assert.throws(() => fs.renameSync(replacement, credential), { code: 'EBUSY' });
    fs.writeFileSync('/probe/legacy/ready', '');
    const timer = setInterval(() => {
      if (!fs.existsSync('/probe/legacy/rotated')) return;
      const observed = JSON.stringify([readCredential(credential), readCredential('/probe/authority/auth.json')]);
      fs.writeFileSync('/probe/legacy/observed', observed);
      clearInterval(timer);
    }, 100);
    setTimeout(() => clearInterval(timer), 60_000).unref();
  `,
    legacyPath,
  ]);
  const waitFor = async file => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const content = await fs.readFile(path.join(legacyDir, file), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (content !== undefined && (file === 'ready' || content)) return content;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`The legacy mount probe did not create ${file}`);
  };
  await waitFor('ready');
  // The operator and the legacy task have distinct mount namespaces.
  const canonical = path.join(homeDir, '.codex', '.hive-mind-auth', 'auth.json');
  await fs.writeFile(`${canonical}.synthetic`, '{"synthetic":"rotated"}', { mode: 0o600 });
  await fs.rename(`${canonical}.synthetic`, canonical);
  await fs.writeFile(path.join(legacyDir, 'rotated'), '');
  assert.deepEqual(JSON.parse(await waitFor('observed')), ['canonical', 'rotated']);
  const taskMounts = [await getMounts(false), await getMounts(true)];
  const results = await Promise.allSettled(names.map((name, index) => docker(['run', '--label', fixtures.label, '--rm', '--name', name, ...sandbox, '--entrypoint', 'node', ...taskMounts[index], image, '--max-old-space-size=64', '-e', `(${verifyMountedTask})()`, String(index), JSON.stringify(['sessions', 'archived_sessions', 'thread-writer-locks', 'rollout-migrations', '.hive-mind-sqlite', session(index)])])));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  for (const directory of directories) for (const index of [0, 1]) assert.equal(await fs.readFile(path.join(fixture, `home/.codex/${directory}/task-${index}`), 'utf8'), 'persisted');
  for (const index of [0, 1]) {
    const work = path.join(homeDir, '.codex/.hive-mind-sqlite-forks', session(index), 'work');
    assert.equal(await fs.readFile(path.join(work, 'task-' + index), 'utf8'), 'persisted');
    await assert.rejects(fs.stat(path.join(work, 'task-' + (1 - index))), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(homeDir, '.codex/.hive-mind-audit', session(index), 'task-' + index), 'utf8'), 'persisted');
  }
  const sqlite = path.join(homeDir, '.codex/.hive-mind-sqlite');
  await Promise.all([0, 1].map(index => mergeTaskDatabases({ sqlite, sessionId: session(index) })));
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(sqlite, 'state_5.sqlite'), { readOnly: true });
  assert.deepEqual(
    db
      .prepare('SELECT id FROM threads ORDER BY id')
      .all()
      .map(row => row.id),
    ['0', '1']
  );
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  db.close();
  assert.ok((await fs.lstat(credential)).isSymbolicLink());
  assert.equal(await fs.readFile(credential, 'utf8'), '{"synthetic":"rotated"}');
  console.log('Installed-package mount backing verified for direct and routed tasks. Legacy file bind returned EBUSY and retained the retired credential.');
} finally {
  await fixtures.cleanup([...names, legacyName]);
  await fs.rm(credential, { force: true });
  await Promise.all(['.hive-mind-auth', '.hive-mind-sqlite', '.hive-mind-sqlite-forks', '.hive-mind-audit'].map(name => fs.rm(path.join(homeDir, '.codex', name), { recursive: true, force: true })));
  await fs.rm(path.join(homeDir, '.hive-mind'), { recursive: true, force: true });
}
