import console from 'node:console';
// The Docker task job installs the production Bun pin, including its GFM renderer.
import assert from 'node:assert/strict';
import { markdown } from 'bun';
import { buildAutoMergeBlockedComment } from '../../src/lib/automation/automation-stop-reporting.mjs';
import { asMergeBlocker, prerequisiteHold } from '../../src/lib/github/merge/merge-prerequisites.mjs';

const url = 'https://github.com/other/lib/pull/85';
const sourceUrl = 'https://github.com/example/project/pull/12';
const text = '**nested _emphasis_** `code` [x](https://docs.github.com/actions) <img src=x> ' + '🌍'.repeat(240);
const item = { source: 'pull request description', sourceUrl, text, references: [{ owner: 'other', repo: 'lib', number: 85, url, state: 'open', kind: 'pull request' }] };
for (const count of [1, 2]) {
  const hold = asMergeBlocker(prerequisiteHold({ ok: true, unresolved: Array(count).fill(item) }));
  const body = buildAutoMergeBlockedComment({ blockers: [hold, { reason: 'review_bot_findings', message: '1 unresolved review.' }], issueNumber: 84 });
  const html = markdown.html(body);
  assert.ok(html.includes(count === 1 ? '1 declared merge prerequisite is' : '2 declared merge prerequisites are'));
  assert.equal(html.match(/<strong>/g)?.length, 2);
  assert.equal(html.match(/<li>\s*(?:<p>)?<strong>/g)?.length, 2);
  assert.equal(html.match(/<a href=/g)?.length, count * 2);
  for (const link of [url, sourceUrl]) assert.ok(html.includes('href="' + link + '"'));
  assert.ok(html.includes('🌍…'));
  assert.doesNotMatch(html, /<img|\uFFFD|\*\*1|reopen|manual merge|requirements are satisfied/i);
}
console.log('Verified rendered prerequisite labels, nested evidence, Unicode and source links.');

const unmet = {
  reason: 'incomplete_issue_requirements',
  message: 'Issue requirements have not been verified for this pull request.',
  details: ['link-foundation/package-registry-manager#288: blocked requirement: Verify a real trusted run, exact published revisions and a clean consumer install. (**Missing authorized JFrog access**.\n- No live upload or licensed scan.)'],
};
const registry = markdown.html(buildAutoMergeBlockedComment({ blockers: [unmet], issueNumber: 294 }));
assert.equal(registry.match(/<li>\s*(?:<p>)?<strong>/g)?.length, 1);
assert.match(registry, /#288: blocked requirement: Verify a real trusted run.*Missing authorized JFrog access.*No live upload/);
assert.match(registry, /refresh the requirements report/);
assert.doesNotMatch(registry, /\*\*|#287|#290|reopen|manual|ready to merge|merge_prerequisite|requirements are satisfied/i);
console.log('Verified registry 295 evidence and next steps.');
