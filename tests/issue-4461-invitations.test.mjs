// @hive-mind-test-suite default,pr-essential
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autoAcceptInviteForRepo } from '../src/lib/github/repositories/accept-invite.mjs';
import { pendingInvitations, buildProgressMessage } from '../src/lib/github/auth/telegram-accept-invitations.mjs';

const repo = { id: 5, repository: { id: 20, full_name: 'O/R' } };
const org = { state: 'pending', organization: { login: 'O' } };
const result = value => ({ code: 0, stdout: JSON.stringify(value) });
const interrupted = () => {
  throw Object.assign(new Error('response lost private-canary'), { code: 'ECONNRESET' });
};
async function solve({ remaining = [[]], repos = [[repo]], orgs = [[]], patch = () => result({}), member = {}, collaborators = [[]] } = {}) {
  const calls = [],
    logs = [];
  const run = async cmd => {
    calls.push(cmd);
    if (cmd.includes('PATCH')) return patch();
    if (cmd.includes('/user/repos?')) return result(collaborators);
    if (cmd.includes('/user/repository_invitations')) return result(calls.some(c => c.includes('PATCH')) ? remaining : repos);
    if (cmd.includes('/orgs/')) return result(member);
    if (cmd.includes('/user/memberships/orgs')) return result(orgs);
    throw new Error('unexpected call');
  };
  const accepted = await autoAcceptInviteForRepo('o', 'r', async line => logs.push(line), true, { run, installationToken: false });
  return { ...accepted, log: logs.join('\n'), writes: calls.filter(c => c.includes('PATCH')) };
}

test('typed invitation pages are required before accepting or claiming none pending', async () => {
  for (const repos of [[], [repo], [[{ ...repo, id: -2 }]], [[repo, repo]], [[{ ...repo, id: 'not-an-id' }]]]) {
    const outcome = await solve({ repos });
    assert.deepEqual(outcome.writes, []);
    assert.deepEqual(outcome.unchecked, ['repository invitations']);
    assert.doesNotMatch(outcome.log, /No pending invitation found/);
    await assert.rejects(pendingInvitations(async args => result(args[1].includes('repository') ? repos : [[]])));
  }
});
test('a successful process with an invalid receipt does not verify a repository invitation', async () => {
  const outcome = await solve();
  assert.equal(outcome.acceptedRepo, false);
  assert.equal(outcome.writes.length, 1);
  assert.match(outcome.log, /unconfirmed/i);
  assert.doesNotMatch(outcome.log, /No pending invitation found/);
});
test('an old or mismatched organization receipt is checked against active membership', async () => {
  const input = { repos: [[]], orgs: [[org]], patch: () => result({ state: 'active', organization: { login: 'other' } }) };
  for (const active of [true, false]) {
    const outcome = await solve({ ...input, member: { ...org, state: active ? 'active' : 'pending' } });
    assert.equal(outcome.acceptedOrg, active);
    assert.equal(outcome.writes.length, 1);
  }
});
test('a lost PATCH reply requires the same repository identity, no pending invitation and direct collaboration', async () => {
  for (const id of [20, 21]) {
    const outcome = await solve({ patch: interrupted, collaborators: [[{ id, full_name: 'o/r' }]] });
    assert.equal(outcome.writes.length, 1);
    assert.equal(outcome.acceptedRepo, id === 20);
    assert.doesNotMatch(outcome.log, /private-canary|No pending invitation found/);
  }
});
test('the compact Telegram card preserves counts and warns on errors even when all fail', () => {
  const card = buildProgressMessage({ acceptedRepos: [], acceptedOrgs: [], errors: Array(100).fill('unconfirmed '.repeat(10)), totalRepos: 100, totalOrgs: 0, processedRepos: 100, processedOrgs: 0, isComplete: true });
  assert.ok(card.length < 4096);
  assert.match(card, /100 error/);
  assert.doesNotMatch(card, /✅/);
});

test('Telegram edits the original reply through the injected runner and never sends a continuation on edit refusal', async () => {
  const { registerAcceptInvitesCommand } = await import('../src/lib/github/auth/telegram-accept-invitations.mjs');
  const { renderProgressMarkdownV2 } = await import('../src/lib/telegram/messages/telegram-markdown-validator.mjs');
  for (const refused of [true, false]) {
    const writes = [],
      sends = [],
      edits = [];
    let handle;
    registerAcceptInvitesCommand(
      {
        command(_name, fn) {
          handle = fn;
        },
      },
      {
        isOldMessage: () => false,
        isForwardedOrReply: () => false,
        isGroupChat: () => true,
        isChatAuthorized: () => true,
        addBreadcrumb: async () => {},
        runGh: async (args, options) => {
          if (args.includes('PATCH')) {
            writes.push({ args, options });
            return { code: 0, stdout: 'HTTP/2.0 204 No Content\r\n\r\n' };
          }
          return result(args[1].includes('repository') ? [[repo]] : [[]]);
        },
      }
    );
    const chat = { id: -100 },
      message = { message_id: 18, chat };
    const receipt = { message_id: 19, chat, reply_to_message: message };
    await handle({
      chat,
      message,
      reply: async (text, options) => {
        sends.push(options);
        return { ...receipt, text };
      },
      telegram: {
        editMessageText: async (_, id, _inline, text, options) => {
          edits.push({ id, text, options });
          if (refused) throw Object.assign(new Error('Bad Request: message cannot be edited'), { response: { error_code: 400, description: 'message is not editable' } });
          return { ...receipt, ...renderProgressMarkdownV2(text) };
        },
      },
    });
    assert.equal(sends.length, 1);
    assert.equal(sends[0].reply_to_message_id, 18);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].options.singleAttempt, true);
    assert.ok(edits.length > 0 && edits.every(edit => edit.id === 19 && edit.options.parse_mode === 'MarkdownV2'));
    assert.match(edits.at(-1).text, /Successfully accepted 1/);
  }
});

test('a matching pending invitation prevents reconciliation and denial stays distinct from uncertainty', async () => {
  const pending = await solve({ remaining: [[repo]], patch: interrupted, collaborators: [[repo.repository]] });
  assert.equal(pending.acceptedRepo, false);
  assert.match(pending.log, /unconfirmed/);
  const denied = await solve({
    patch: () => {
      throw new Error('HTTP 403 private-canary');
    },
    collaborators: [[repo.repository]],
  });
  assert.equal(denied.acceptedRepo, false);
  assert.match(denied.log, /refused.*permission/);
  assert.doesNotMatch(denied.log, /private-canary/);
});
