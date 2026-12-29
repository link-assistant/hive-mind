import { openJournalWorker } from '../../runtime/journal-worker.mjs';

export async function cancellationJournal(repo, path) {
  const { request, close } = await openJournalWorker(new URL('./dependabot-journal-worker.mjs', import.meta.url), { repo, path });
  const summary = entry => ({ number: entry.number, baseRefName: entry.baseRefName, mergeCi: { sha: entry.mergeCi.sha } });
  const key = item => ({ id: item.id, attempt: item.attempt });
  return {
    reserve: (entry, item) => request('reserve', summary(entry), key(item)),
    move: (item, from, to) => request('move', key(item), from, to),
    supersede: entry => request('supersede', summary(entry)),
    pending: () => request('pending'),
    close,
  };
}
