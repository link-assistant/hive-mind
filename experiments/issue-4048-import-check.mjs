const m = await import('../src/lib/github/merge/repo-actions.mjs');
console.log(Object.keys(m));
const g = await import('../src/lib/github/merge/merge.mjs');
console.log(typeof g.cancelWorkflowRun, typeof g.default.cancelWorkflowRun);
