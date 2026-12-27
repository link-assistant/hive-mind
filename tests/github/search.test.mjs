// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { labeledIssuesSearch, openIssuesCommand } from '../../src/lib/github/hive/search.mjs';

test('repository monitoring uses issue list even before GitHub indexes a repository', () => {
  assert.equal(openIssuesCommand('repository', 'o', 'r'), 'gh issue list --repo o/r --state open --json url,title,number,createdAt');
  assert.equal(openIssuesCommand('repository', 'o', 'r', 'help wanted'), 'gh issue list --repo o/r --state open --label "help wanted" --json url,title,number,createdAt');
});

test('owner monitoring keeps the owner qualifier, query quoting and repository field', () => {
  assert.equal(openIssuesCommand('organization', 'o'), 'gh search issues org:o is:open --json url,title,number,createdAt,repository');
  assert.equal(openIssuesCommand('user', 'u'), 'gh search issues user:u is:open --json url,title,number,createdAt,repository');
  assert.equal(labeledIssuesSearch('organization', 'o', 'bug').searchQuery, 'org:o is:issue is:open label:bug');
  assert.equal(labeledIssuesSearch('user', 'u', 'help wanted').searchCmd, `gh search issues 'user:u is:issue is:open label:"help wanted"' --json url,title,number,createdAt,repository`);
});
