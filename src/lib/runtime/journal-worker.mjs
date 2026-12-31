import { Worker } from 'node:worker_threads';

// One connection per journal, one outstanding transaction per connection.
// Fail closed on contention, timeout or worker loss. Never replay a reservation
// with an unknown outcome, the next pass reconciles it from the durable journal.
let active = 0;
export async function openJournalWorker(url, workerData) {
  if (active >= 4) throw new Error('SQLite journal workers busy');
  const worker = new Worker(url, {
    workerData,
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 32 },
  });
  active++;
  let pending;
  let failure;
  const fail = error => {
    failure ??= error;
    pending?.reject(failure);
  };
  worker.on('error', fail);
  worker.on('exit', code => {
    active--;
    fail(new Error('SQLite journal worker exited (' + code + ')'));
  });
  worker.on('message', value => pending?.resolve(value));

  async function exchange(operation, ...args) {
    if (failure) throw failure;
    if (pending) throw new Error('Concurrent SQLite journal request');
    pending = Promise.withResolvers();
    const timer = setTimeout(() => fail(new Error('SQLite journal timed out')), 15000);
    try {
      if (operation) worker.postMessage({ operation, args });
      return await pending.promise;
    } catch (error) {
      failure ??= error;
      await worker.terminate();
      throw error;
    } finally {
      clearTimeout(timer);
      pending = null;
    }
  }
  async function request(operation, ...args) {
    const value = await exchange(operation, ...args);
    if (value instanceof Error) throw value;
    return value;
  }
  await request();
  return {
    request,
    async close() {
      try {
        if (!failure) await request('close');
      } finally {
        await worker.terminate();
      }
    },
  };
}
