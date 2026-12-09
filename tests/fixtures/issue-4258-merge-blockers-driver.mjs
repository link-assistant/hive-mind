// @hive-mind-test-skip
/**
 * Child process for tests/issue-4258-merge-blockers.test.mjs: runs the real
 * getMergeBlockers against the fake `gh` on PATH (issue-4258-fake-gh.mjs).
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
const { getMergeBlockers } = await import('../../src/solve.auto-merge-helpers.lib.mjs');
const result = await getMergeBlockers('G-Ivan-A', 'mango_ba_prompts', 520, false, 1, null);
console.log(`RESULT ${JSON.stringify({ blockers: result.blockers, ciStatus: result.ciStatus?.status, outOfBandRuns: (result.outOfBandRuns || []).map(run => `${run.name}:${run.event}:${run.status}`), pagesRequested })}`);
