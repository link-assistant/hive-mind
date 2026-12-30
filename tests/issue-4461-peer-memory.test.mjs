/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { peerMemoryArgs } from '../scripts/lib/mounted-native-runtime.mjs';

const refused = Object.assign(new Error('runc'), { stderr: 'cannot enter cgroupv2 "docker" with domain controllers -- it is in threaded' });
const denied = new Error('daemon refused cleanup');
const lost = new Error('lost run receipt');

function probe(runError, cleanupError) {
  let name;
  return peerMemoryArgs({
    image: 'fixture',
    bytes: 268435456,
    log: () => {},
    async docker(args) {
      if (args[0] === 'run') {
        name = args[args.indexOf('--name') + 1];
        assert.match(name, /^hive-memory-probe-/u);
        if (runError) throw runError;
        return;
      }
      assert.equal(args[0], 'ps');
      if (cleanupError === 'absent') return { stdout: '' };
      if (cleanupError) throw cleanupError;
      return { stdout: '' };
    },
  });
}

test('peer probe requires confirmed removal, including after cgroup fallback', async () => {
  assert.deepEqual(await probe(), ['--memory', '268435456']);
  assert.deepEqual(await probe(refused, 'absent'), []);
  await assert.rejects(probe(null, denied), { cause: denied });
  await assert.rejects(probe(refused, denied), { cause: denied });
  await assert.rejects(probe(null, { stderr: 'No such container: another' }), /cleanup/u);
});

test('peer probe retains the launch error and any failed cleanup', async () => {
  await assert.rejects(probe(lost, 'absent'), error => error === lost);
  await assert.rejects(probe(lost, denied), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [lost, denied]);
    return true;
  });
});

test('mount fixture cleanup requires an owned immutable ID and verified absence', async () => {
  const { mountedPeers } = await import('../scripts/lib/mounted-native-runtime.mjs');
  const id = 'a'.repeat(64);
  for (const scenario of ['removed', 'lost', 'retained', 'malformed', 'foreign', 'denied']) {
    const writes = [];
    let reads = 0;
    const peers = mountedPeers(async args => {
      if (args[0] === 'ps') {
        assert.ok(args.includes('--no-trunc'));
        assert.ok(args.includes('label=' + peers.label));
        if (scenario === 'denied') throw denied;
        if (scenario === 'malformed') return { stdout: 'bad' };
        return { stdout: reads++ && scenario !== 'retained' ? '' : id + ' ' + (scenario === 'foreign' ? 'replacement' : 'test') };
      }
      writes.push(args);
      if (scenario === 'lost' || scenario === 'retained') throw lost;
    });
    if (['removed', 'lost'].includes(scenario)) await peers.cleanup(['test']);
    else await assert.rejects(peers.cleanup(['test']));
    assert.deepEqual(writes, ['removed', 'lost', 'retained'].includes(scenario) ? [['rm', '--force', id]] : []);
  }
});

test('removing file controls keeps the shared refresh peers running', async () => {
  const { mountedPeers } = await import('../scripts/lib/mounted-native-runtime.mjs');
  const shared = 'a'.repeat(64);
  const control = 'b'.repeat(64);
  const running = new Map([
    [shared, 'shared'],
    [control, 'file'],
  ]);
  const peers = mountedPeers(async args => {
    if (args[0] === 'ps') return { stdout: Array.from(running, entry => entry.join(' ')).join('\n') };
    assert.equal(args[0], 'rm');
    running.delete(args.at(-1));
  });
  await peers.cleanup(['shared', 'file'], ['file']);
  assert.deepEqual([...running.keys()], [shared]);
  await peers.cleanup(['shared', 'file']);
  assert.equal(running.size, 0);
});
