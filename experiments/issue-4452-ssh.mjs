import process from 'node:process';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

// Optional integration with the installed OpenSSH server on stdin/stdout.
// No listening socket, permanent user keys or host configuration changes.
export async function sshClient(t, env) {
  const sshd = process.env.HIVE_MIND_TEST_SSHD;
  if (!sshd) {
    await writeFile(join(env.HOME, 'ssh'), '#!/bin/bash\n[[ "$1 $2 $3" == "-T -- test-host" ]] || exit 16\nexec bash -c "$4"\n', { mode: 0o700 });
    return [];
  }
  const keys = await mkdtemp(join(homedir(), '.hive-ssh-test-'));
  t.after(() => rm(keys, { recursive: true, force: true }));
  // The host and client use separate key pairs and a private known hosts file.
  for (const path of [sshd, keys, env.HOME]) assert.match(path, /^\/[a-zA-Z0-9_./-]+$/);
  const searchPath = env.PATH.split(':')
    .filter(entry => /^\/[a-zA-Z0-9_./+-]+$/.test(entry))
    .join(':');
  const generate = name => promisify(execFile)('ssh-keygen', ['-q', '-t', 'ed25519', '-f', join(keys, name), '-N', '']);
  await generate('host');
  await generate('client');
  await writeFile(join(keys, 'hosts'), 'test-host ' + (await readFile(join(keys, 'host.pub'), 'utf8')));
  await writeFile(join(keys, 'server.conf'), ['HostKey ' + keys + '/host', 'AuthorizedKeysFile ' + keys + '/client.pub', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'DisableForwarding yes', 'AuthenticationMethods publickey', 'PermitTTY no', 'PermitRootLogin no', 'UsePAM no', 'UseDNS no', 'SetEnv HOME=' + env.HOME + ' PATH=' + searchPath + ' HIVE_MIND_STATE_DIR=' + env.HOME + ' npm_config_offline=true', ''].join('\n'));
  const config = join(keys, 'client.conf');
  await writeFile(config, ['Host test-host', 'StrictHostKeyChecking yes', 'UserKnownHostsFile ' + keys + '/hosts', 'GlobalKnownHostsFile /dev/null', 'IdentityFile ' + keys + '/client', 'IdentitiesOnly yes', 'BatchMode yes', 'ProxyCommand ' + sshd + ' -ie -f ' + keys + '/server.conf', ''].join('\n'));
  return ['--ssh-config', config];
}
