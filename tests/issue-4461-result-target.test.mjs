/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyResults } from '../src/lib/github/solve/results.mjs';

const pr = number => ({ number, url: 'https://github.com/org/project/pull/' + number, state: 'MERGED', title: 'done', headRefName: 'work', headRepository: { nameWithOwner: 'org/project' }, createdAt: '2026-01-01T10:00:00Z', updatedAt: '2026-01-01T11:00:00Z' });
function fixture(t) {
  const path = process.env.PATH;
  const root = mkdtempSync(join(tmpdir(), 'verify-result-'));
  t.after(() => {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh
cd "${root}" || exit 1
echo "$*" >> calls
case "$1 $2" in
 "api user") echo solver ;;
 "pr view") cat detail ;;
 "pr list") cat list ;;
 *) exit 1 ;;
esac
`,
    { mode: 0o755 }
  );
  process.env.PATH = root + ':' + path;
  return async ({ number = 7, url = '', detail = pr(7), list = [pr(8)], fork = false } = {}) => {
    writeFileSync(join(root, 'detail'), JSON.stringify(detail));
    writeFileSync(join(root, 'list'), JSON.stringify(list));
    writeFileSync(join(root, 'calls'), '');
    const result = await verifyResults('org', 'project', 'work', 6, number, url, new Date('2026-01-01T09:00:00Z'), { watch: true, fork }, false, false, null, null, null, null, null, false, 'new', null, null, null, {});
    return { ...result, calls: readFileSync(join(root, 'calls'), 'utf8') };
  };
}

test('a newer pull request on the same branch cannot replace the named result', async t => {
  const verify = fixture(t);
  for (const input of [{}, { number: '7' }, { number: null, url: pr(7).url }]) {
    const result = await verify(input);
    assert.match(result.calls, /pr view 7 /);
    assert.doesNotMatch(result.calls, /pr list|pr edit|pr ready/);
    assert.equal(result.prTitleHasPlaceholder, false);
  }
});
test('foreign and contradictory results leave verification inconclusive before publication', async t => {
  const verify = fixture(t);
  for (const input of [{ detail: pr(8) }, { url: pr(8).url }, { detail: { ...pr(7), headRefName: 'other' } }, { detail: { ...pr(7), url: 'https://github.com/foreign/project/pull/7' } }, { detail: { ...pr(7), errors: [{}] } }, { detail: { ...pr(7), state: 'CLOSED' } }, { number: null, list: [pr(8), pr(7)] }, { number: null, list: [pr(7)], detail: { ...pr(7), headRepository: { nameWithOwner: 'other/project' } } }]) {
    const result = await verify(input);
    assert.equal(result.verificationInconclusive, true, JSON.stringify(input));
    assert.doesNotMatch(result.calls, /pr edit|pr ready| -X /);
  }
});
test('branch discovery verifies the source repository and refuses truncated history', async t => {
  const verify = fixture(t);
  const detail = { ...pr(7), headRepository: { nameWithOwner: 'solver/project' } };
  for (const fork of [true, false]) {
    const result = await verify({ number: null, detail: fork ? detail : pr(7), list: [pr(7)], fork });
    assert.match(result.calls, /pr list .*--state all/);
    assert.match(result.calls, /pr view 7 /);
    assert.equal(result.prTitleHasPlaceholder, false);
  }
  for (const list of [Array.from({ length: 31 }, (_, i) => pr(i + 1)), [{ ...pr(7), updatedAt: null }], { error: 'invalid' }]) {
    assert.equal((await verify({ number: null, list })).verificationInconclusive, true);
  }
});
