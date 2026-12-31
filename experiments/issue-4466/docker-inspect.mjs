// Exercise the installed Docker client formatter against a disposable Engine socket.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { refreshTaskImage, TASK_IMAGE_PULL_POLICY_ENV } from '../../src/lib/cli/tasks/image-refresh.mjs';

const folder = await mkdtemp(join(tmpdir(), 'inspect-'));
const socket = join(folder, 'engine.sock');
const image = 'example/local:current';
const local = 'sha256:' + 'a'.repeat(64);
const digest = 'sha256:' + 'b'.repeat(64);
let digests;
const server = createServer((request, response) => {
  response.setHeader('Api-Version', '1.48');
  if (request.url.endsWith('/_ping')) return response.end('OK');
  if (request.method !== 'GET' || !request.url.endsWith('/json')) {
    response.writeHead(404);
    return response.end();
  }
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ Id: local, RepoTags: [image], RepoDigests: digests }));
});
try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
  delete process.env.DOCKER_CONTEXT;
  delete process.env.DOCKER_TLS_VERIFY;
  process.env.DOCKER_HOST = 'unix://' + socket;
  process.env.DOCKER_CONFIG = folder;
  for (digests of [undefined, null, [], ['other/local@' + local, 'example/local@' + digest]]) {
    const result = await refreshTaskImage({ image, env: { [TASK_IMAGE_PULL_POLICY_ENV]: 'never' } });
    assert.equal(result.error, null);
    assert.equal(result.digest, digests?.length ? digest : local);
    assert.equal(result.digestSource, digests?.length ? 'repository' : 'image-id');
  }
} finally {
  server.close();
  await rm(folder, { recursive: true, force: true });
}
