/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { GitHostingProvider } from '../src/lib/git-hosting/index.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';
import { buildLogUploadFailureComment } from '../src/lib/github/logs/log-upload-failure.mjs';
import { attachLogToGitHub } from '../src/lib/github/index.mjs';
import { parseGhUploadLogOutput, splitLogIntoLineAlignedParts, uploadLogWithGhUploadLog } from '../src/lib/github/logs/log-upload.mjs';

const page = 'https://github.com/o/logs/tree/main/run';
const rawUrl = 'https://raw.githubusercontent.com/o/logs/main/run/file.log';
const receipt = '🔗 ' + page + '\n📄 ' + rawUrl + '\n';
const parsed = output => parseGhUploadLogOutput(output);
test('a label cannot authorize an unrelated upload target', () => {
  for (const target of ['https://example.com/o/logs', 'https://user@github.com/o/logs', 'https://github.com/o/logs?token=hidden', 'https://github.com/o/logs/issues/1', 'https://gist.github.com/o/not-an-id']) {
    assert.equal(parsed('Type: 📦 Repository\n🔗 ' + target).url, null);
  }
  assert.equal(parsed(receipt + '🔗 https://github.com/o/other').url, null);
  assert.equal(parsed(receipt + 'File count: 0').url, null);
  assert.equal(parsed(receipt + 'Type: 📝 Gist').url, null);
  assert.equal(parsed(receipt).url, page);
});

test('raw links must correspond to the upload owner, repository and path', () => {
  for (const wrong of ['https://example.org/run/log', 'https://raw.githubusercontent.com/other/logs/main/run/file.log', 'https://raw.githubusercontent.com/o/logs/main/run2/log']) {
    assert.equal(parsed(receipt.replace(rawUrl, wrong)).rawUrl, null);
  }
  assert.equal(parsed(receipt).rawUrl, rawUrl);
});

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'receipts-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const logFile = path.join(directory, 'source.log');
  await fs.writeFile(logFile, 'hello\nworld\n');
  return { directory, logFile };
}

test('missing receipts and lost replies stop further writes, including parts and fallback', async t => {
  const { logFile } = await fixture(t);
  for (const outcome of [
    { code: 0, stdout: 'uploaded' },
    { code: 0, stdout: '', stderr: receipt },
    { code: 1, stdout: receipt, stderr: 'EOF' },
    { code: 1, stderr: 'unexpected EOF after POST' },
    { code: 1, signal: 'SIGKILL' },
  ]) {
    let calls = 0;
    const result = await uploadLogWithGhUploadLog({
      logFile,
      isPublic: true,
      partSizeBytes: 4,
      sanitize: async ({ sourcePath, destPath }) => fs.copyFile(sourcePath, destPath),
      runUpload: async () => {
        calls++;
        return outcome;
      },
      sleep: async () => {},
      publishToBranch: async () => {
        calls++;
        return { success: true, url: page };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.success, false);
    assert.match(result.failureReason, /unconfirmed/i);
  }
});

test('part writes resume short writes and fail if the device stops accepting bytes', async t => {
  const { directory, logFile } = await fixture(t);
  const open = fs.open;
  let stalled = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    const write = handle.write.bind(handle);
    handle.write = (buffer, offset = 0) => (stalled ? { bytesWritten: 0 } : write(buffer, offset, Math.min(2, buffer.length - offset)));
    return handle;
  });
  const split = () => splitLogIntoLineAlignedParts({ sourcePath: logFile, directory, partSizeBytes: 5 });
  const parts = await split();
  assert.equal((await Promise.all(parts.map(file => fs.readFile(file, 'utf8')))).join(''), 'hello\nworld\n');
  stalled = true;
  await assert.rejects(split(), /short write/i);
});

test('a lost upload reply suppresses repeat attempts and unsafe manual replay advice', async t => {
  const { directory, logFile } = await fixture(t);
  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
  });
  await fs.writeFile(path.join(directory, 'gh-upload-log'), '#!/bin/sh\necho attempt >> "$(dirname "$0")/calls"\necho "uploaded"\n', { mode: 0o755 });
  process.env.PATH = directory + path.delimiter + originalPath;
  await fs.writeFile(logFile, 'a transcript line\n'.repeat(8000));
  const posts = [];
  const $ = first => {
    if (Array.isArray(first)) return Promise.resolve({ code: 0, stdout: 'public', stderr: '' });
    return async () => {
      if (first?.stdin) posts.push(JSON.parse(first.stdin).body);
      return { code: 0, stdout: first?.stdin ? JSON.stringify({ id: 123, body: JSON.parse(first.stdin).body }) : 'public', stderr: '' };
    };
  };
  const args = { logFile, targetType: 'pr', targetNumber: 4462, owner: 'example', repo: 'test', $, log: async () => {}, uploadRetryDelaysMs: [], recordResources: async () => {} };
  assert.equal(await attachLogToGitHub(args), false);
  assert.equal(await attachLogToGitHub(args), false);
  assert.equal(await fs.readFile(path.join(directory, 'calls'), 'utf8'), 'attempt\n');
  assert.equal(posts.length, 1);
  assert.match(posts[0], /no verified upload receipt/);
  assert.doesNotMatch(buildLogUploadFailureComment({ failureReason: 'Upload unconfirmed.', logFile, logSizeBytes: 12 }), /gh-upload-log "/);
});

test('snippet acknowledgements must identify the selected host and upload before any fallback', async t => {
  const { logFile } = await fixture(t);
  let reply;
  t.mock.method(GitHostingProvider.prototype, 'createGist', async () => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  for (const [provider, id, url] of [
    ['gitlab', 123, 'https://gitlab.com/-/snippets/123'],
    ['bitbucket', 's123', 'https://bitbucket.org/snippets/team/s123/session-log'],
  ]) {
    let branches = 0;
    const upload = () =>
      withTarget({ provider }, () =>
        uploadLogWithGhUploadLog({
          logFile,
          sanitize: ({ sourcePath, destPath }) => fs.copyFile(sourcePath, destPath),
          publishToBranch: async () => {
            branches++;
            return { success: true, url: page };
          },
        })
      );
    for (reply of [{ id, url: page }, { id, url: url + '?token=example' }, { id: 'other', url }, {}, new Error('unexpected EOF')]) {
      const failed = await upload();
      assert.equal(failed.success, false);
      assert.equal(failed.uncertain, true);
      assert.equal(branches, 0);
    }
    reply = { id, url };
    assert.equal((await upload()).url, url);
    reply = Object.assign(new Error('forbidden'), { status: 403 });
    assert.equal((await upload()).url, page);
    assert.equal(branches, 1);
  }
});
