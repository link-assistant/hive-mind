// Issue #2072: verify the github-merge <-> github-merge-ci-wait import cycle resolves.
const m = await import('../src/lib/github/merge/merge.mjs');
const w = await import('../src/lib/github/merge/ci-wait.mjs');
const q = await import('../src/lib/telegram/merge/queue.mjs');
console.log('named waitForCI:', typeof m.waitForCI);
console.log('named waitForBranchCI:', typeof m.waitForBranchCI);
console.log('default.waitForCI:', typeof m.default.waitForCI);
console.log('default.waitForBranchCI:', typeof m.default.waitForBranchCI);
console.log('wait module waitForCI:', typeof w.waitForCI);
console.log('MergeQueueProcessor:', typeof q.MergeQueueProcessor);
