/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUIRED_DOOD_MOUNT_RELATIVE_PATHS, verifyDoodMountBacking } from '../src/verify-agent-runtime.mjs';
import { mapDockerMountSources } from '../src/docker-mount-namespace.lib.mjs';

test('DooD admission flags overlay and shadowed solve locks before task launch', async () => {
  const homeDir = '/home/box';
  const state = homeDir + '/.hive-mind';
  const locks = state + '/state/solve-locks';
  const mount = (target, type = 'ext4') => `1 0 0:1 / ${target} rw - ${type} device rw`;
  const base = [mount('/', 'overlay'), mount('/run/docker.sock'), mount('/tmp/start-command/logs'), ...REQUIRED_DOOD_MOUNT_RELATIVE_PATHS.filter(rel => rel !== '.hive-mind').map(rel => mount(homeDir + '/' + rel))];
  const check = (...extra) => verifyDoodMountBacking({ homeDir, detectDood: true, mountInfoContent: [...base, ...extra].join('\n') });
  await assert.rejects(check(), /solve-locks.*migrate-state/);
  await assert.rejects(check(mount(state, 'overlay')), /migrate-state/);
  await assert.rejects(check(mount(state), mount(locks, 'tmpfs')), /solve-locks.*migrate-state/);
  await check(mount(state));
  const target = homeDir + '/.solve-locks';
  const mapped = mapDockerMountSources([{ source: locks, target }], [{ Type: 'bind', Source: '/srv/hive', Destination: state }]);
  assert.deepEqual(mapped, [{ source: '/srv/hive/state/solve-locks', target }]);
});
