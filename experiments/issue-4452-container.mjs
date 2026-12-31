// The shell harness owns the disposable root. Keep host Docker and SSH
// credentials outside the isolated container, including for nested commands.
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { sshClient } from './issue-4452-ssh.mjs';

const container = process.env.HIVE_HANDOVER_CONTAINER;
assert.match(container, /^[0-9a-f]{64}$/);
const manager = './src/hive-manager/cli.sh';
const deploy = ['deploy', '--name', container, 'in-place'];
const clients = { host: [manager, ...deploy], inside: ['docker', 'exec', container, 'hive-manager', 'in-place'] };
if (process.env.HIVE_MIND_TEST_SSHD) clients.ssh = [manager];

for (const [route, client] of Object.entries(clients)) {
  for (const backend of process.env.HIVE_HANDOVER_BACKEND === 'docker' ? ['docker'] : ['screen', 'tmux']) {
    test(route + ' activation and rollback with ' + backend, { timeout: 45000 }, async t => {
      const [command, ...args] = client;
      if (route === 'ssh') args.push(...(await sshClient(t, process.env)), '--host', 'test-host', ...deploy);
      const worker = spawn('docker', ['exec', '-i', container, 'node', '/tmp/replay/experiments/probe.mjs', backend, '--client'], { stdio: ['pipe', 'pipe', 'inherit'] });
      const exited = once(worker, 'close');
      const expected = ['apply', 'rollback'];
      let supervisor;
      try {
        for await (const line of createInterface({ input: worker.stdout })) {
          if (!line.startsWith('Awaiting client ')) {
            console.log(line);
            continue;
          }
          const verb = expected.shift();
          assert.equal(line, 'Awaiting client ' + verb);
          const result = await promisify(execFile)(command, [...args, verb, ...(verb === 'apply' ? ['2.0.0'] : [])]);
          const status = JSON.parse(result.stdout);
          assert.equal(status.healthy, true);
          assert.equal(status.running.version, verb === 'apply' ? '2.0.0' : '1.0.0');
          supervisor ??= status.supervisor;
          assert.equal(status.supervisor, supervisor);
          console.log(route, backend, verb, status.supervisor, status.controller, status.running);
          worker.stdin.write(verb + '\n');
          if (!expected.length) worker.stdin.end();
        }
        assert.deepEqual(await exited, [0, null]);
        assert.deepEqual(expected, []);
      } finally {
        worker.stdin.end();
        // EOF lets the in-container probe run its finally block before the next case.
        await exited;
      }
    });
  }
}
