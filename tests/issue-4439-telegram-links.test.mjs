/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preloadAllLocales } from '../src/lib/i18n/i18n.mjs';
import { pullRequestIssueUrl } from '../src/lib/github/issues/pull-request-issue-url.mjs';
import { appendIssueLine, appendPullRequestLine, formatStartingWorkSessionMessage, formatSessionCompletionMessage } from '../src/lib/logging/work-session-formatting.mjs';
import { reportLivePullRequestLink } from '../src/lib/sessions/live-pr-link.mjs';
import { buildTelegramInfoBlock } from '../src/lib/telegram/messages/telegram-ui-messages.mjs';
import { SolveQueue } from '../src/lib/telegram/solve/queue.mjs';

await preloadAllLocales();
const pr = 'https://github.com/o/r/pull/9';
const context = { owner: 'o', repo: 'r', number: 9, type: 'pull', normalized: pr };
const local = 'https://github.com/o/r/issues/7';
const foreign = 'https://github.com/team/project/issues/42';
const block = resolvedIssueUrl => buildTelegramInfoBlock({ urlKind: 'pullRequest', url: pr, requester: 'tester', resolvedIssueUrl, optionsRaw: '--verbose', locale: 'en' });

test('PR-origin links require positive evidence and never guess from a branch', async () => {
  assert.equal(await pullRequestIssueUrl(context, { body: 'Fixes #7', closingIssuesReferences: [{ url: local }] }), local);
  assert.equal(await pullRequestIssueUrl(context, { body: 'Closes team/project#42', closingIssuesReferences: [{ url: foreign }] }), foreign);
  assert.equal(await pullRequestIssueUrl(context, { body: 'Resolves ' + foreign, closingIssuesReferences: [{ url: foreign }] }), foreign);
  assert.equal(await pullRequestIssueUrl(context, { body: 'See #7', headRefName: 'issue-7' }), null);
  assert.equal(await pullRequestIssueUrl(context, {}), undefined);
  assert.equal(await pullRequestIssueUrl(context, { body: '', closingIssuesReferences: [{ url: foreign }] }), foreign);
  for (const value of [undefined, null]) assert.doesNotMatch(block(value), /Issue:|no linked/i);
});

function checkLinks(message, url) {
  assert.ok(message.includes('Issue: ' + url + '\nPull request: ' + pr + '\n\n🛠 Options:'), message);
  assert.equal(message.split(url).length, 2);
  assert.equal(message.split(pr).length, 2);
}

test('launch, running update, persisted context and completion group both links above options once', async () => {
  const infoBlock = block(local);
  const sessionName = 'task';
  checkLinks(formatStartingWorkSessionMessage({ sessionName, infoBlock }), local);
  assert.equal(appendIssueLine(appendPullRequestLine(infoBlock, pr), local), infoBlock);
  const sessionInfo = { infoBlock, locale: 'en', command: 'solve', urlContext: { ...context, resolvedIssueUrl: local }, resolvedIssueUrl: local, chatId: 1, messageId: 2 };
  const edits = [];
  let saved;
  const refresh = (url, completed = false) =>
    reportLivePullRequestLink({
      bot: { telegram: {} },
      sessionName,
      sessionInfo,
      completed,
      lookupIssue: async () => url,
      persist: () => {
        saved = globalThis.structuredClone(sessionInfo);
      },
      editMessage: async (...args) => edits.push(args[4]),
    });
  await refresh(foreign);
  checkLinks(edits[0], foreign);
  assert.equal(saved.urlContext.resolvedIssueUrl, foreign);
  assert.equal(saved.resolvedIssueUrl, foreign);
  await refresh(undefined, true);
  await refresh(foreign, true);
  assert.equal(edits.length, 1);
  checkLinks(formatSessionCompletionMessage({ sessionName, sessionInfo, infoBlock: sessionInfo.infoBlock, pullRequestUrl: pr, exitCode: 0 }), foreign);
  await refresh(null, true);
  assert.equal(saved.infoBlock, block(null));
});

test('queue shows the linked issue while waiting, running and after completion', async t => {
  const queue = new SolveQueue({ autoStart: false, getRunningProcesses: async () => ({ count: 0, processes: [] }), getRunningIsolatedSessions: async () => ({ count: 0, byTool: {} }), getRunningSessionItems: async () => [] });
  t.after(() => queue.stop());
  queue.executeCallback = async () => ({ success: true, sessionId: 'task' });
  const item = queue.enqueue({ url: pr, args: [pr], tool: 'claude', urlContext: { ...context, resolvedIssueUrl: local } });
  const check = async url => {
    const status = await queue.formatDetailedStatus();
    const links = Array.from(status.matchAll(/\]\(([^)]+)\)/g), match => match[1]);
    assert.deepEqual(links, [url, pr], status);
  };
  await check(local);
  assert.equal(queue.getQueueSummary().pending[0].resolvedIssueUrl, local);
  queue.getToolQueue('claude').shift();
  queue.processing.set(item.id, item);
  item.setStarting();
  assert.equal(queue.getQueueSummary().processing[0].resolvedIssueUrl, local);
  await check(local);
  await queue.executeItem(item);
  queue.recordSessionCompletion({ sessionName: 'task', command: 'solve', exitCode: 0, status: 'executed', resolvedIssueUrl: foreign });
  await check(foreign);
});

test('task list and status show both URLs to the requester', async () => {
  const { registerPauseResumeCommands } = await import('../src/lib/telegram/commands/telegram-pause-resume-command.mjs');
  const entry = { sessionName: 'task', sessionInfo: { url: pr, isolationBackend: 'docker', requesterUserId: 1, urlContext: { ...context, resolvedIssueUrl: local } } };
  const replies = [];
  const handlers = registerPauseResumeCommands(
    { command() {} },
    {
      monitor: {
        getActiveSessions: () => [entry],
        findTrackedSessionByIdentifier: () => entry,
        getDockerTaskControlState: async () => ({ success: true, state: 'running' }),
      },
      safeReply: async (_, text) => replies.push(text),
    }
  );
  for (const command of ['list', 'status']) {
    await handlers[command]({ chat: { type: 'private' }, from: { id: 1 }, message: { text: '/' + command + ' task' } });
    assert.deepEqual(replies.at(-1).split('\n').slice(-2), ['Issue: ' + local, 'Pull request: ' + pr]);
  }
});

test('multiple references do not establish the primary combined issue', async () => {
  const refs = Array.from({ length: 14 }, (_, index) => ({ url: 'https://github.com/link-foundation/gh-manager/issues/' + (index + 42) }));
  assert.equal(await pullRequestIssueUrl({ owner: 'link-foundation', repo: 'gh-manager' }, { body: '', closingIssuesReferences: refs }), undefined);
});
