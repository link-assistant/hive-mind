// Exercise the image's actual Codex registration. MCP can report "enabled"
// even when the first tool call cannot find the browser (issue #4357).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

const { enabled, transport } = JSON.parse(execFileSync('codex', ['mcp', 'get', '--json', 'playwright'], { encoding: 'utf8' }));
assert.equal(enabled, true);
assert.equal(transport.type, 'stdio');
const page = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end('<title>Hive Mind browser check</title>');
});
page.listen(0, '127.0.0.1');
await once(page, 'listening');
const server = spawn(transport.command, transport.args, { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
let sequence = 0;
const send = message => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

async function request(method, params) {
  const id = ++sequence;
  send({ id, method, params });
  for (;;) {
    const { value, done } = await lines.next();
    assert.ok(!done, `Playwright MCP closed during ${method}`);
    const { id: reply, result, error } = JSON.parse(value);
    if (reply !== id) continue; // Ignore notifications.
    assert.ok(!error && result && !result.isError, `${params.name ?? method}: ${JSON.stringify(error ?? result)}`);
    return result;
  }
}

try {
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'image-check', version: '1' } });
  send({ method: 'notifications/initialized' });
  const result = await request('tools/call', { name: 'browser_navigate', arguments: { url: `http://127.0.0.1:${page.address().port}/` } });
  assert.ok(
    result.content.some(item => item.text?.includes('Hive Mind browser check')),
    JSON.stringify(result)
  );
  await request('tools/call', { name: 'browser_close', arguments: {} });
  console.log('Playwright MCP browser_navigate and browser_close passed');
} finally {
  server.stdin.end();
  page.close();
}
