/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { syncYouTrackIssueToGitHub } from '../src/lib/github/issues/youtrack-sync.mjs';
import { fetchYouTrackIssues } from '../src/youtrack/index.mjs';
import { updateYouTrackIssue } from '../src/youtrack/solve.mjs';
const config = { url: 'https://fixture.youtrack.cloud', projectCode: 'A', apiKey: 'synthetic', stage: 'Ready', nextStage: 'Review' };
const issue = { id: 'A-1', summary: 'example', stage: 'Ready' };
const log = async () => {};
const url = 'https://github.com/org/repo/issues/12';
const mock =
  handler =>
  (first, ...values) =>
    Array.isArray(first) ? handler(first.join(' '), values) : mock(handler);
const response = data => ({ code: 0, stdout: JSON.stringify(data) });

test('denied, partial or malformed GitHub lists cannot cause duplicate issues', async () => {
  for (const result of [{ code: 1, stderr: 'denied' }, response([{ incomplete_results: true, items: [] }]), response([[{}]]), response([[], { error: 'limit' }])]) {
    let writes = 0;
    const run = mock(cmd => {
      if (!cmd.includes('--paginate')) writes++;
      return result;
    });
    await assert.rejects(syncYouTrackIssueToGitHub(issue, 'org', 'repo', config, run, log));
    assert.equal(writes, 0);
  }
});
test('closed matches on later pages stay closed and are excluded from Hive', async () => {
  const run = mock(() => response([[], [{ state: 'closed', title: '[A-1] old', number: 12, html_url: url }]]));
  assert.equal(await syncYouTrackIssueToGitHub(issue, 'org', 'repo', config, run, log), null);
});
test('require exact title, body, label and URL after one creation', async () => {
  for (const stale of [true, false]) {
    let writes = 0,
      row;
    const run = mock((cmd, args) => {
      if (cmd.includes('--paginate')) return response([[]]);
      if (cmd.includes('create')) {
        writes++;
        row = { state: 'open', html_url: url, number: 12, title: args.find(v => v.startsWith('[A-1]')), body: stale ? 'other' : args.find(v => v.includes('## YouTrack')), labels: [{ name: 'help wanted' }] };
        return { code: 0, stdout: url };
      }
      return response(row);
    });
    const result = syncYouTrackIssueToGitHub(issue, 'org', 'repo', config, run, log);
    if (stale) await assert.rejects(result);
    else assert.equal((await result).number, 12);
    assert.equal(writes, 1);
  }
});
test('YouTrack paginates through empty page, rejects HTTP 200 errors and holds stage on an ambiguous comment', async t => {
  let calls = 0;
  const replies = [[{ id: '2-1', idReadable: 'A-1', summary: 'one' }], [{ id: '2-2', idReadable: 'A-2', summary: 'two' }], [], { error: 'denied' }, {}];
  t.mock.method(globalThis, 'fetch', async () => globalThis.Response.json(replies[calls++]));
  assert.deepEqual(
    (await fetchYouTrackIssues(config)).map(row => row.id),
    ['A-1', 'A-2']
  );
  await assert.rejects(fetchYouTrackIssues(config));
  assert.equal(await updateYouTrackIssue('A-1', config, 'https://github.com/org/repo/pull/1', log), false);
  assert.equal(calls, 5);
});

test('stage change requires matching readback on the original YouTrack issue', async t => {
  let stage = 'Ready',
    stale = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = options.body && JSON.parse(options.body);
    if (url.includes('/comments')) return globalThis.Response.json({ id: 'note', text: body.text });
    if (body) {
      assert.equal(body.customFields[0].name, 'State');
      if (!stale) stage = body.customFields[0].value.name;
      return globalThis.Response.json({ id: '2-1' });
    }
    return globalThis.Response.json({ id: '2-1', idReadable: 'A-1', customFields: [{ name: 'State', value: { name: stage } }] });
  });
  for (stale of [true, false]) assert.equal(await updateYouTrackIssue('A-1', config, 'https://github.com/org/repo/pull/1', log), !stale);
});
