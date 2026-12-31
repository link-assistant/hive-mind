import { ProcessRunner } from 'command-stream/process-runner';
import { streamWithRouterAuthenticationGuard } from '../../src/lib/router/command-stream.mjs';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createWriteStream } from 'node:fs';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';

// Exactly 513 MiB through a real pipe. Respect backpressure in the producer,
// disable capture as in the agent adapter and retain only a count in the reader.
const produce = `
  const { once } = require('node:events');
  const chunk = Buffer.alloc(65536, 97);
  (async () => {
    for (let i = 0; i < 513 * 16; i++) {
      if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');
    }
    process.exitCode = 7;
  })();
`;
const command = new ProcessRunner({ mode: 'exec', file: process.execPath, args: ['--max-old-space-size=32', '-e', produce] }, { capture: false, mirror: false, stdin: 'ignore' });
let bytes = 0;
let exits = 0;
async function* syntheticStream() {
  for await (const event of streamWithRouterAuthenticationGuard({ command, tool: 'codex', env: {} })) {
    if (event.type === 'stdout') {
      bytes += event.data.length;
      yield event.data;
    }
    if (event.type === 'exit') exits++;
  }
}
if (process.env.SYNTHETIC_ARCHIVE) {
  await pipeline(syntheticStream(), createGzip(), createWriteStream(process.env.SYNTHETIC_ARCHIVE, { flags: 'wx', mode: 0o600 }));
} else {
  for await (const chunk of syntheticStream()) assert.ok(chunk.length);
}
assert.equal(bytes, 513 * 1024 * 1024);
assert.equal(command.result.code, 7);
assert.equal(exits, 1);
process.stdout.write(JSON.stringify({ bytes, code: command.result.code, exits }));
