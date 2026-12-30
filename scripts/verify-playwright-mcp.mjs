// A registered server can fail on first navigation (issue #4357). The image
// build has a 90 s outer deadline. Keep protocol contents out of public logs.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

function registration() {
  try {
    const { enabled, transport } = JSON.parse(execFileSync('codex', ['mcp', 'get', '--json', 'playwright'], { encoding: 'utf8', stdio: 'pipe', timeout: 10000, killSignal: 'SIGKILL' }));
    if (enabled === true && transport?.type === 'stdio' && typeof transport.command === 'string' && Array.isArray(transport.args)) return transport;
  } catch {
    throw new Error('Could not read the Codex Playwright registration');
  }
  throw new Error('Expected an enabled Playwright stdio registration');
}

async function verify(transport, page, visited) {
  const server = spawn(transport.command, transport.args, { stdio: ['pipe', 'pipe', 'ignore'] });
  let failure;
  const stop = reason => {
    failure ??= reason;
    server.kill('SIGKILL');
  };
  const closed = new Promise(resolve => server.once('close', resolve));
  server.on('error', () => stop('server process failed'));
  server.stdin.on('error', () => stop('input pipe failed'));
  server.stdout.on('error', () => stop('output pipe failed'));
  let bytes = 0;
  server.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) stop('protocol output exceeded 1 MiB');
  });
  const lines = createInterface({ input: server.stdout });
  lines.on('error', () => stop('reading protocol output failed'));
  const replies = lines[Symbol.asyncIterator]();
  const deadline = setTimeout(() => stop('probe timed out'), 70000);
  let sequence = 0;
  const send = message => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

  async function request(method, params) {
    const id = ++sequence;
    const operation = params.name ?? method;
    send({ id, method, params });
    for (;;) {
      const { value, done } = await replies.next();
      if (done || failure) throw new Error(`Playwright MCP ${operation} failed (${failure ?? 'unexpected EOF'})`);
      let reply;
      try {
        reply = JSON.parse(value);
      } catch {
        throw new Error(`Playwright MCP ${operation} returned invalid JSON`);
      }
      if (reply?.jsonrpc !== '2.0') throw new Error('Invalid Playwright MCP envelope');
      if (reply.id === undefined && typeof reply.method === 'string') continue;
      const result = reply.result;
      if (reply.id !== id || 'error' in reply || !result || result.isError || (method === 'tools/call' && !Array.isArray(result.content))) {
        throw new Error(`Playwright MCP ${operation} returned a failed or invalid response`);
      }
      return result;
    }
  }

  try {
    const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'image-check', version: '1' } });
    if (!init.capabilities?.tools) throw new Error('Playwright MCP did not advertise tools');
    send({ method: 'notifications/initialized' });
    const result = await request('tools/call', { name: 'browser_navigate', arguments: { url: `http://127.0.0.1:${page.address().port}/` } });
    await request('tools/call', { name: 'browser_close', arguments: {} });
    if (!visited() || !result.content.some(item => item?.type === 'text' && typeof item.text === 'string' && item.text.includes('Hive Mind browser check'))) throw new Error('Playwright MCP did not verify the local page');
    server.stdin.end();
    if ((await closed) !== 0 || failure) throw new Error(`Playwright MCP ${failure ?? 'server exit was unsuccessful'}`);
  } finally {
    clearTimeout(deadline);
    lines.close();
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    await closed;
  }
}

const transport = registration();
let visited = false;
const page = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/') visited = true;
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end('<title>Hive Mind browser check</title>');
});
try {
  page.listen(0, '127.0.0.1');
  await once(page, 'listening');
  await verify(transport, page, () => visited);
  console.log('Playwright MCP browser_navigate and browser_close passed');
} finally {
  page.close();
  page.closeAllConnections();
}
