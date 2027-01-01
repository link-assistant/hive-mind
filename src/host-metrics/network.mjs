import { createServer, get } from 'node:https';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { lstat } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { readBoundedFile } from '../hive-manager/lib/files.mjs';
import { interval, sample } from './sample.mjs';

const maxBytes = 4 * 1024 * 1024;
const label = /^[a-zA-Z0-9_.-]{1,64}$/;
export const privateAddress = value => isIPv4(value) && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value);

export async function settings(directory, role) {
  const read = name => readBoundedFile(join(directory, name), 32768, 'metrics ' + name, { noFollow: true });
  const config = JSON.parse(await read(role + '.json'));
  const { host, address = '127.0.0.1', port = 9468, paths = {}, minutes = 10, peer = '127.0.0.1' } = config;
  if (!label.test(host || '') || typeof host !== 'string' || !privateAddress(address) || !privateAddress(peer) || !Number.isInteger(port) || port < 1024 || port > 65535 || !Number.isInteger(minutes) || minutes < 5 || minutes > 10 || Object.keys(paths).length > 16 || Object.entries(paths).some(([name, path]) => !label.test(name) || typeof path !== 'string' || !path.startsWith('/'))) throw new Error('Invalid metrics configuration');
  const path = role + '.key';
  const keyInfo = await lstat(join(directory, path));
  if (keyInfo.mode & 0o077 || keyInfo.nlink !== 1 || keyInfo.uid !== process.getuid()) throw new Error('Use a private, owner-only metrics key');
  const tls = { ca: await read('ca.crt'), key: await read(path), cert: await read(role + '.crt'), minVersion: 'TLSv1.3', rejectUnauthorized: true };
  const fingerprint = new X509Certificate(await read((role === 'server' ? 'client' : 'server') + '.crt')).fingerprint256;
  return { host, address, peer, port, paths, minutes, mounts: role === 'client' ? config.mounts : undefined, gpu: config.gpu === true, tls, fingerprint };
}

export function metricsServer(config, collect = sample) {
  const history = [];
  let sequence = 0;
  let timer;
  let stopped = false;
  async function update() {
    const start = Date.now();
    try {
      const value = await collect(config, ++sequence, history.at(-1));
      if (Buffer.byteLength(JSON.stringify(value)) <= 32000) history.push(value);
      while (history.length > (config.minutes * 60000) / interval) history.shift();
    } catch {
      console.error('Host metrics sample failed');
    }
    if (!stopped) timer = setTimeout(update, Math.max(500, interval - (Date.now() - start)));
  }
  const server = createServer({ ...config.tls, requestCert: true, handshakeTimeout: 3000, maxHeaderSize: 2048, headersTimeout: 3000, requestTimeout: 3000 }, (req, res) => {
    const socket = req.socket;
    res.setHeader('Connection', 'close');
    if (socket.remoteAddress !== config.peer || !socket.authorized || socket.getPeerCertificate().fingerprint256 !== config.fingerprint) return res.writeHead(403).end();
    if (req.method !== 'GET' || !['/v1/current', '/v1/history'].includes(req.url) || req.headers['transfer-encoding'] || req.headers['content-length']) return res.writeHead(400).end();
    if (!history.length || Date.now() - history.at(-1).timestamp > 3 * interval) return res.writeHead(503).end();
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(req.url.endsWith('history') ? history : history.at(-1)));
  });
  server.maxConnections = 8;
  server.setTimeout(3000, socket => socket.destroy());
  server.on('connection', socket => {
    if (socket.remoteAddress !== config.peer) socket.destroy();
  });
  server.once('listening', update);
  server.once('close', () => {
    stopped = true;
    clearTimeout(timer);
  });
  return server;
}

export function validateSample(value, host, now = Date.now()) {
  if (value?.version !== 1 || value.scope !== 'host' || value.host !== host || !Number.isSafeInteger(value.sequence) || value.sequence < 1 || !Number.isSafeInteger(value.timestamp) || value.timestamp > now || now - value.timestamp > interval * 3 || !Array.isArray(value.volumes) || value.volumes.length > 19) throw new Error('Wrong host, stale or invalid metrics');
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const capacity = row => count(row?.totalBytes) && row.totalBytes > 0 && count(row.availableBytes) && count(row.usedBytes) && row.availableBytes + row.usedBytes <= row.totalBytes;
  const devices = new Set();
  const roles = new Set();
  if (!Array.isArray(value.gaps) || value.gaps.some(gap => typeof gap !== 'string' || !/^[\w.-]{1,72}$/.test(gap))) throw new Error('Invalid host measurement gaps');
  for (const row of value.volumes) {
    if (!capacity(row) || typeof row.id !== 'string' || !label.test(row.id) || devices.has(row.id) || !Array.isArray(row.roles) || !row.roles.length) throw new Error('Invalid host filesystem');
    devices.add(row.id);
    if ((row.files != null || row.freeFiles != null) && (!count(row.files) || !count(row.freeFiles) || row.freeFiles > row.files)) throw new Error('Invalid host inode counts');
    for (const role of row.roles) {
      if (typeof role !== 'string' || !label.test(role) || roles.has(role)) throw new Error('Invalid host filesystem role');
      roles.add(role);
    }
  }
  const disk = value.disk;
  if (devices.size || disk !== undefined) {
    const row = value.volumes.find(volume => volume.id === disk?.id);
    if (!row || disk.totalBytes !== row.totalBytes || disk.usedBytes !== row.usedBytes || disk.availableBytes !== row.availableBytes || value.volumes.some(volume => volume.availableBytes < row.availableBytes)) throw new Error('Inconsistent host disk summary');
  }
  if (value.memory !== undefined && (!capacity(value.memory) || value.memory.usedBytes + value.memory.availableBytes !== value.memory.totalBytes)) throw new Error('Invalid host RAM counters');
  for (const pressure of [value.ioPressure, value.memoryPressure, value.cpu?.psi]) if (pressure != null && (!Number.isFinite(pressure) || pressure < 0 || pressure > 100)) throw new Error('Invalid host pressure');
  return value;
}

export async function requestMetrics(config, history = false) {
  const { address, port, tls, host, fingerprint } = config;
  const body = await new Promise((resolve, reject) => {
    // network-retry-ok: The monitor reconnects at the next five-second sample. A failed health probe must stay visible.
    const request = get({ ...tls, hostname: address, port, agent: false, path: history ? '/v1/history' : '/v1/current', signal: AbortSignal.timeout(3000) }, response => {
      if (response.statusCode !== 200 || response.socket.getPeerCertificate().fingerprint256 !== fingerprint) return request.destroy(new Error('Metrics unavailable or untrusted'));
      const chunks = [];
      let length = 0;
      response.on('error', reject);
      response.on('data', chunk => {
        length += chunk.length;
        if (length > (history ? maxBytes : 32000)) request.destroy(new Error('Oversized metrics'));
        else chunks.push(chunk);
      });
      response.on('end', () => (response.complete ? resolve(Buffer.concat(chunks)) : reject(new Error('Incomplete metrics'))));
    });
    request.on('error', reject);
  });
  const value = JSON.parse(body);
  if (!history) return validateSample(value, host);
  if (!Array.isArray(value) || !value.length || value.length > 120) throw new Error('Invalid metrics history');
  validateSample(value.at(-1), host);
  for (const [i, row] of value.entries()) {
    validateSample(row, host, row.timestamp);
    if (i && (row.sequence <= value[i - 1].sequence || row.timestamp <= value[i - 1].timestamp)) throw new Error('Out-of-order metrics');
  }
  return value;
}

export async function remoteSample(directory = process.env.HIVE_MIND_METRICS_CLIENT) {
  return requestMetrics(await settings(directory, 'client'));
}
