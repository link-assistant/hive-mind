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
      assert.deepEqual(args, ['rm', '--force', name]);
      if (cleanupError === 'absent') throw Object.assign(new Error('missing'), { stderr: 'Error response from daemon: No such container: ' + name + '\n' });
      if (cleanupError) throw cleanupError;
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
