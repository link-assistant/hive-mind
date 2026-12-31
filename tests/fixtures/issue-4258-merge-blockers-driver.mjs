// @hive-mind-test-skip
/**
 * Child process for tests/issue-4258-merge-blockers.test.mjs: runs the real
 * getMergeBlockers (or, with FAKE_DRIVER=waitForCI, the /merge and
 * --auto-merge waitForCI) against the fake `gh` on PATH (issue-4258-fake-gh.mjs).
 * github.com pages are served by a stubbed fetch: with FAKE_ACTIONS=disabled
 * the repository page has no Actions tab and /actions answers 404, as it did
 * for G-Ivan-A/mango_ba_prompts while Actions was disabled.
 * Prints `RESULT <json>` on the last line.
 */
const pagesRequested = [];
const realFetch = globalThis.fetch;
// Only github.com pages are faked; module bootstrapping (use-m) keeps the real fetch.
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://github.com/')) return realFetch(url, options);
  pagesRequested.push(String(url));
  const disabled = process.env.FAKE_ACTIONS !== 'enabled';
  const tabs = `<a data-tab-item="code"></a><a data-tab-item="issues"></a>${disabled ? '' : '<a data-tab-item="actions"></a>'}`;
  const status = /\/actions(\/|$)/.test(String(url)) && disabled ? 404 : 200;
  return { status, text: async () => tabs };
};
if (process.env.FAKE_DRIVER === 'waitForCI') {
  const { waitForCI } = await import('../../src/lib/github/merge/ci-wait.mjs');
  let polls = 0;
  const startedAt = Date.now();
  const result = await waitForCI('G-Ivan-A', 'mango_ba_prompts', 520, { timeout: 3_000, pollInterval: 50, onStatusUpdate: async () => polls++ }, false);
  console.log(`RESULT ${JSON.stringify({ ...result, polls, elapsedMs: Date.now() - startedAt, pagesRequested })}`);
  process.exit(0);
}
const { getMergeBlockers } = await import('../../src/lib/github/merge/auto-merge-helpers.mjs');
const result = await getMergeBlockers('G-Ivan-A', 'mango_ba_prompts', 520, false, process.env.FAKE_GH_SCENARIO?.startsWith('missing-workflow') ? 12 : 1, null);
console.log(`RESULT ${JSON.stringify({ blockers: result.blockers, ciStatus: result.ciStatus?.status, outOfBandRuns: (result.outOfBandRuns || []).map(run => `${run.name}:${run.event}:${run.status}`), pagesRequested })}`);
