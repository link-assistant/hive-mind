// Reproduction of the TDZ error from tests/deliberate-draft-restarts-ai-2312.test.mjs (issue #3469 R3):
// a static import of both modules, guards first.
import { resolveDraftBlocker } from '../src/lib/github/merge/auto-merge-guards.mjs';
import { ensurePullRequestIsReady } from '../src/lib/github/pulls/pr-draft-state.mjs';
console.log('ok', typeof resolveDraftBlocker, typeof ensurePullRequestIsReady);
