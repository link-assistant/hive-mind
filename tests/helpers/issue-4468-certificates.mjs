import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { privateAddress, settings } from '../../src/host-metrics/network.mjs';

export async function credentials(cwd, address = '127.0.0.1') {
  if (!privateAddress(address)) throw new Error('Expected a private certificate address');
  // System LibreSSL can encode explicit EC parameters rejected by Node TLS.
  const openssl = (...args) => promisify(execFile)(process.platform === 'darwin' ? '/usr/bin/openssl' : 'openssl', args, { cwd });
  await writeFile(join(cwd, 'ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
  await openssl('req', '-config', 'ca.cnf', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=test-ca', '-days', '1', '-sha256');
  await writeFile(join(cwd, 'san'), 'authorityKeyIdentifier=keyid:always\nsubjectKeyIdentifier=hash\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nsubjectAltName=IP:' + address + '\n');
  for (const role of ['server', 'client']) {
    await writeFile(join(cwd, role + '.json'), JSON.stringify({ host: 'expected' }));
    await openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', role + '.key', '-out', role + '.csr', '-subj', '/CN=' + role);
    await chmod(join(cwd, role + '.key'), 0o600);
    await openssl('x509', '-req', '-in', role + '.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', role + '.crt', '-days', '1', '-extfile', 'san', '-sha256');
    await openssl('verify', '-CAfile', 'ca.crt', role + '.crt');
  }
  const client = await settings(cwd, 'client');
  const config = await settings(cwd, 'server');
  return { client, config };
}
