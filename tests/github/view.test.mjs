// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as github from '../../src/lib/github/index.mjs';
import * as entry from '../../src/lib/github/index.js';

const { ghIssueView, ghPrView, parseGitHubUrl } = github;

test('the JavaScript and MJS entry points expose the same GitHub operations', () => {
  assert.deepEqual(Object.keys(entry), Object.keys(github));
  for (const key of Object.keys(entry)) assert.equal(entry[key], github[key]);
});

test('GitHub views keep arguments, raw output and failure semantics', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hive-view-'));
  const original = process.env.PATH;
  t.after(async () => {
    process.env.PATH = original;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(
    join(dir, 'gh'),
    `#!/bin/sh
case "$*" in
  'issue view 42 --repo owner/project --json number,title') printf '{"number":42}' ;;
  'pr view 17 --repo owner/project --json title') printf '{"title":"draft"}' ;;
  'issue view 43 --repo owner/project --json number,title') printf 'not JSON' ;;
  *) printf 'Could not resolve' >&2; exit 1 ;;
esac
`,
    { mode: 0o755 }
  );
  process.env.PATH = dir + ':' + original;
  const repo = { owner: 'owner', repo: 'project' };
  const issue = await ghIssueView({ ...repo, issueNumber: 42 });
  assert.equal(issue.code, 0);
  assert.deepEqual(issue.data, { number: 42 });
  assert.equal(issue.output, issue.stdout);
  const pr = await ghPrView({ ...repo, prNumber: 17, jsonFields: 'title' });
  assert.deepEqual(pr.data, { title: 'draft' });
  const invalid = await ghIssueView({ ...repo, issueNumber: 43 });
  assert.equal(invalid.data, null);
  assert.equal(invalid.stdout, 'not JSON');
  const missing = await ghPrView({ ...repo, prNumber: 99 });
  assert.equal(missing.code, 1);
  assert.equal(missing.data, null);
  assert.match(missing.output, /Could not resolve/);
});

test('URL recovery preserves the original and canonical pull request', () => {
  const original = 'https://github.com/owner/project/pulls/42#discussion';
  const parsed = parseGitHubUrl(original);
  assert.equal(parsed.original, original);
  assert.equal(parsed.canonical, 'https://github.com/owner/project/pull/42');
  assert.equal(parsed.recovered, true);
});
