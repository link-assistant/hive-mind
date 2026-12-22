// Minimal reproduction: does importing the auto-merge guards module alone throw a TDZ error? (issue #3469 R3)
const which = process.argv[2] || 'guards';
if (which === 'guards') await import('../src/lib/github/merge/auto-merge-guards.mjs');
else if (which === 'draft') await import('../src/lib/github/pulls/pr-draft-state.mjs');
else {
  await import('../src/lib/github/pulls/pr-draft-state.mjs');
  await import('../src/lib/github/merge/auto-merge-guards.mjs');
}
console.log('ok', which);
