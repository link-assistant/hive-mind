/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyBrokenLinks, existsViaGithubApi, recheckUrl } from '../scripts/recheck-broken-links.mjs';
import * as archive from '../scripts/check-web-archive.mjs';

const target = 'https://example.test/x(y)?z!';
test('recovery and archive keep the complete target and account for every failure', () => {
  const line = '* [503] <' + target + '> | failed';
  assert.deepEqual(classifyBrokenLinks(line).transient, [target]);
  assert.deepEqual(archive.extractBrokenUrls(line), [target]);
  const report = '# Summary\n| 🚫 Errors | 2 |\n## Errors per input\n';
  for (const broken of [report + line, report + line + '\n* [NEW] <x>', report + line + '\n* [503] <https://x.test', report + line + '\ntruncated']) {
    assert.equal(archive.parseFailureEntries(broken).complete, false);
  }
  assert.equal(archive.parseFailureEntries(report + line + '\n' + line).complete, true);
});
for (const [script, output] of [
  ['recheck-broken-links', 'all_recovered'],
  ['check-web-archive', 'all_archived'],
]) {
  test(script + ' cannot claim success from an unrecognized report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'links-4461-'));
    try {
      const file = join(dir, 'report');
      writeFileSync(file, '# Summary\n| 🚫 Errors | 1 |\n## Errors per input\n* [NEW] <file:///missing>');
      const result = spawnSync(process.execPath, ['scripts/' + script + '.mjs'], { encoding: 'utf8', env: { ...process.env, LYCHEE_OUTPUT: file, RECOVERED_OUTPUT: join(dir, 'recovered'), GITHUB_OUTPUT: '' } });
      assert.match(result.stdout, new RegExp(output + '=false'));
      if (output === 'all_archived') assert.equal(result.status, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
test('a dropped body cannot establish recovery, and a permanent response is released', async () => {
  let attempts = 0;
  const answer = await recheckUrl(target, [0], async () =>
    ++attempts === 1
      ? new globalThis.Response(
          new globalThis.ReadableStream({
            start(c) {
              c.error(new Error('reset'));
            },
          })
        )
      : new globalThis.Response('complete')
  );
  assert.equal(attempts, 2);
  assert.equal(answer.ok, true);
  let cancelled = false;
  assert.equal(
    (
      await recheckUrl(
        target,
        [],
        async () =>
          new globalThis.Response(
            new globalThis.ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
            { status: 403 }
          )
      )
    ).ok,
    false
  );
  assert.equal(cancelled, true);
});
test('GitHub fallback requires matching resource and successful envelope', async () => {
  const repo = 'https://github.com/o/r/';
  const issue = { number: 7, html_url: repo + 'issues/7' };
  const sha = 'a'.repeat(40);
  const file = { path: 'a.md', sha, type: 'file', html_url: repo + 'blob/main/a.md' };
  for (const [path, body, expected] of [
    ['issues/7', issue, true],
    ['issues/7', { ...issue, errors: [{}] }, false],
    ['issues/7', { ...issue, number: 8 }, false],
    ['issues/7', { message: 'denied' }, false],
    ['pull/7/files', issue, false],
    ['pull/7/files', { ...issue, html_url: repo + 'pull/7', pull_request: { html_url: repo + 'pull/7' } }, true],
    ['commit/aaaaaaa', { sha, html_url: repo + 'commit/' + sha }, true],
    ['commit/bbbbbbb', { sha }, false],
    ['blob/main/a.md', file, true],
    ['blob/main/b.md', file, false],
    ['tree/main/a.md', file, false],
    ['tree/main/docs', [{ ...file, path: 'docs/a.md', html_url: repo + 'blob/main/docs/a.md' }], true],
    ['tree/main/docs', [], false],
  ])
    assert.equal(await existsViaGithubApi(repo + path, async () => globalThis.Response.json(body)), expected, path);
});
test('Wayback distinguishes absent from uncertain and verifies the archived target and time', async () => {
  const timestamp = '20261223010000';
  const snapshot = { url: 'http://web.archive.org/web/' + timestamp + '/' + target, status: '200', available: true, timestamp };
  const check = async body => archive.checkWaybackMachine(target, async () => globalThis.Response.json(body));
  const closest = patch => check({ archived_snapshots: { closest: { ...snapshot, ...patch } } });
  assert.equal((await closest({})).available, true);
  assert.equal((await check({ archived_snapshots: {} })).available, false);
  for (const patch of [{ status: '404' }, { url: snapshot.url + 'wrong' }, { timestamp: '20261300000000' }, { url: 'https://wrong.test' }]) assert.equal((await closest(patch)).available, null);
  assert.equal((await check({ error: 'denied' })).available, null);
});

test('invalid backoff cannot collapse the retry schedule into a burst', () => {
  const r = spawnSync(process.execPath, ['scripts/recheck-broken-links.mjs'], { encoding: 'utf8', env: { ...process.env, LYCHEE_OUTPUT: 'missing-report-4461', GITHUB_OUTPUT: '', RECHECK_DELAYS_MS: '-1,NaN' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /RECHECK_DELAYS_MS requires/);
});
