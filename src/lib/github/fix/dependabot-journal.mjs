import { Worker } from 'node:worker_threads';

// One connection per dependency pass, one outstanding transaction per connection.
// Fail closed on contention, timeout or worker loss. Never replay a reservation
// with an unknown outcome, the next pass reconciles it from the durable journal.
let active = 0;
export async function cancellationJournal(repo, path) {
  if (active >= 4) throw new Error('Dependabot journal workers busy');
  const worker = new Worker(new URL('./dependabot-journal-worker.mjs', import.meta.url), {
    workerData: { repo, path },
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
    fail(new Error('Dependabot journal worker exited (' + code + ')'));
  });
  worker.on('message', value => pending?.resolve(value));

  async function request(operation, ...args) {
    if (failure) throw failure;
    if (pending) throw new Error('Concurrent Dependabot journal request');
    pending = Promise.withResolvers();
    const timer = setTimeout(() => fail(new Error('Dependabot journal timed out')), 15000);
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
  await request();
  const summary = entry => ({ number: entry.number, baseRefName: entry.baseRefName, mergeCi: { sha: entry.mergeCi.sha } });
  const key = item => ({ id: item.id, attempt: item.attempt });
  return {
    reserve: (entry, item) => request('reserve', summary(entry), key(item)),
    move: (item, from, to) => request('move', key(item), from, to),
    supersede: entry => request('supersede', summary(entry)),
    pending: () => request('pending'),
    async close() {
      if (!failure) await request('close');
      await worker.terminate();
    },
  };
}
