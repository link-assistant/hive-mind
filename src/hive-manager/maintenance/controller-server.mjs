import { createServer } from 'node:net';
import { rm } from 'node:fs/promises';
import { once } from 'node:events';

// The caller holds the instance lock through listen and shutdown.
export async function serveController(controller, socket) {
  await rm(socket, { force: true });
  const server = createServer(client => {
    client.on('error', () => client.destroy());
    let input = '';
    client.setEncoding('utf8');
    client.on('data', chunk => {
      input += chunk;
      if (input.length > 256) return client.destroy();
      if (!input.includes('\n')) return;
      client.pause();
      if (!/^[a-z-]+(?: [a-z0-9.+-]+(?: [a-z0-9.,@+-]+)?)?\n$/i.test(input)) return client.end(JSON.stringify({ failed: 'Invalid controller request' }));
      const [verb, version, helpers] = input.trim().split(' ');
      void controller.operate(verb, version, helpers).then(
        data => !client.destroyed && client.end(JSON.stringify(data)),
        e => !client.destroyed && client.end(JSON.stringify({ failed: e.message, ...controller.status() }))
      );
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  return server;
}
