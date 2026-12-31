/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatLogForIssue, submitReport } from '../src/lib/github/error-reporter.mjs';
import { checkSupersededByBase } from '../src/lib/github/fix/dependabot-superseded.mjs';

test('medium error reports neither claim a nonexistent attachment nor publish the local path', async () => {
  const result = await formatLogForIssue('x'.repeat(65000) + 'last event', '/private/path');
  assert.equal(result.method, 'truncated');
  assert.match(result.content, /last event/);
  assert.doesNotMatch(result.content, /private|attached/);
});
test('a denied or concealed base file is not evidence that its dependency was removed', async () => {
  const diff = ['a', 'b'].map(name => 'diff --git a/' + name + '.txt b/' + name + '.txt\n--- a/' + name + '.txt\n+++ b/' + name + '.txt\n@@ -1 +1 @@\n-numpy==1.1.1\n+numpy==1.2.3').join('\n');
  for (const stderr of ['gh: Not Found (HTTP 404)', 'git credential helper not found', 'HTTP 403']) {
    const run = async (cmd, args) => (args[0] === 'pr' ? { code: 0, stdout: diff } : args[1].includes('a.txt') ? { code: 0, stdout: 'numpy==1.2.4' } : { code: 1, stderr });
    const answer = await checkSupersededByBase({ repository: { fullName: 'o/r' }, pullRequest: { number: 2, baseRefName: 'main' }, run });
    assert.equal(answer.superseded, false, answer.reason);
  }
});

test('error reporter verifies the issue URL and content and removes the private report file', async () => {
  const { readFile } = await import('node:fs/promises');
  const url = 'https://github.com/link-assistant/hive-mind/issues/41';
  for (const mode of ['stale', 'wrong', 'ok']) {
    let file;
    let count = 0;
    const command =
      () =>
      async (parts, ...values) => {
        if (parts[0].includes('create')) {
          count++;
          file = values[1];
          assert.equal(await readFile(file, 'utf8'), 'diagnostic');
          return { code: 0, stdout: mode === 'wrong' ? 'https://github.com/o/r/issues/1' : url };
        }
        return { code: 0, stdout: JSON.stringify({ url, title: 'example', body: mode === 'stale' ? 'old' : 'diagnostic' }) };
      };
    const result = submitReport('example', 'diagnostic', command);
    if (mode === 'ok') assert.equal(await result, url);
    else await assert.rejects(result, /confirm/);
    assert.equal(count, 1);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
});
