/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardIssueCreation, openPullsForIssue } from '../src/lib/github/pulls/open-for-issue.mjs';
import { dispatch } from '../src/lib/git-hosting/commands.mjs';
import { withTarget } from '../src/lib/git-hosting/context.mjs';
import { getProvider } from '../src/lib/git-hosting/index.mjs';

const target = { owner: 'org', repo: 'project', issueNumber: 217 };
const fixtures = {
  github: { id: 999, number: 218, state: 'open', head: { ref: 'feature' }, body: 'Fixes #217' },
  gitlab: { id: 999, iid: 218, state: 'opened', source_branch: 'feature', description: 'Fixes #217' },
  bitbucket: { id: 218, state: 'OPEN', source: { branch: { name: 'feature' } }, description: 'Fixes #217' },
};
for (const [provider, row] of Object.entries(fixtures)) {
  function inventory(rows) {
    const api = getProvider(provider);
    api.client.request = async () => (provider === 'bitbucket' ? { values: rows } : rows);
    return {
      ...target,
      $:
        () =>
        async (strings, ...args) => {
          const [command, ...argv] = String.raw(strings, ...args).split(' ');
          assert.equal(command, 'gh');
          return { code: 0, stdout: await dispatch(api, argv) };
        },
    };
  }
  const body = provider === 'github' ? 'body' : 'description';
  const local = { github: 'number', gitlab: 'iid', bitbucket: 'id' }[provider];
  for (const field of [body, local, 'state']) {
    test(provider + ' incomplete ' + field + ' cannot authorize a second PR', () =>
      withTarget({ provider }, async () => {
        const incomplete = { ...row };
        delete incomplete[field];
        await assert.rejects(guardIssueCreation(inventory([incomplete])), /Incomplete PR lookup/);
      })
    );
  }
  test(provider + ' complete, empty and conflicting PR inventories', () =>
    withTarget({ provider }, async () => {
      const [candidate] = await openPullsForIssue(inventory([row]));
      assert.equal(candidate.number, 218);
      await guardIssueCreation(inventory([{ ...row, [body]: null }]));
      await guardIssueCreation(inventory([]));
      await assert.rejects(
        guardIssueCreation(
          inventory([
            { ...row, [body]: 'unrelated' },
            { ...row, [body]: 'changed' },
          ])
        ),
        /Incomplete PR lookup/
      );
    })
  );
}
