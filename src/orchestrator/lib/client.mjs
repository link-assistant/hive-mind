import { fetchWithRetry } from '../../lib/network/retry.mjs';
import { createLinoClient } from 'lino-rest-api';
import { setTimeout as sleep } from 'node:timers/promises';

export function clientFor(address, token = process.env.HIVE_ORCHESTRATOR_TOKEN) {
  const url = new URL(address.includes('://') ? address : `http://${address}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !/^\/(?:api\/(?:latest|v0)\/?)?$/.test(url.pathname)) throw new Error('Expected an orchestrator HOST:PORT or HTTP(S) URL');
  if (url.pathname === '/') url.pathname = '/api/latest';
  const buildClient = maxAttempts =>
    createLinoClient(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      fetch: (resource, options) => fetchWithRetry(resource, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) }, { maxAttempts }),
    });
  const client = buildClient();
  return {
    // Readiness and load balancing must see unavailable hosts immediately.
    probe: async headers => (await buildClient(1).get('/solve/queue', { headers })).data,
    snapshot: async headers => (await client.get('/solve/queue', { headers })).data,
    limits: async (locale, { tool, detailed, localTelegram } = {}) => (await client.get('/solve/limits', { query: { locale, ...(localTelegram && { localTelegram: 'true' }), ...(tool && { tool }), ...(detailed && { detailed: 'true' }) } })).data.message,
    enqueue: async (command, payload, headers) => (await client.post(`/${command}/enqueue`, payload, { headers })).data,
    task: async (id, headers) => (await client.get(`/solve/task/${encodeURIComponent(id)}`, { headers })).data,
  };
}

export async function connect(endpoint, start = true) {
  if (endpoint !== 'local') return clientFor(endpoint);
  const { localClient } = await import('./sidecar.mjs');
  return localClient(start);
}

export async function submit(endpoint, command, args, mode, dependency) {
  const client = await connect(endpoint);
  const task = await client.enqueue(command, { args, ...(mode && { mode }), ...(dependency && { dependency }) });
  console.log(`[orchestrator] Accepted ${command} ${task.id}`);
  return { client, task };
}

// Preserve Hive's concurrency and per-issue outcome semantics. Hold the next
// admission until this Hive's pending solve leaves the queue, even with -c N.
export function hiveDispatcher(endpoint, bulk, enqueue = submit, delay = sleep) {
  let admission = Promise.resolve();
  return async (args, { waitForNextAttempt = false } = {}) => {
    let release;
    const previous = admission;
    admission = new Promise(resolve => {
      release = resolve;
    });
    await previous;
    try {
      const { client, task } = await enqueue(endpoint, 'solve', args);
      if (bulk && !waitForNextAttempt) return 0;
      let current = task;
      while (!['completed', 'failed', 'cancelled'].includes(current.status)) {
        if (current.status === 'running') release();
        await delay(1000);
        current = await client.task(task.id);
      }
      return current.exitCode ?? (current.status === 'completed' ? 0 : 1);
    } finally {
      release();
    }
  };
}
