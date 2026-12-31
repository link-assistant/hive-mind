/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Linter } from 'eslint';
import streams from '../eslint-rules/no-leaked-streams.mjs';
import timers from '../eslint-rules/no-leaked-timers.mjs';
import wrappers from '../eslint-rules/no-underscore-passthrough-wrapper.mjs';
import markdown from '../eslint-rules/no-unescaped-telegram-markdown.mjs';
import sends from '../eslint-rules/no-unsafe-telegram-send.mjs';
import paginate from '../eslint-rules/require-gh-paginate.mjs';
import publication from '../eslint-rules/require-sanitized-output.mjs';

const lint = (rule, source) => new Linter().verify(source, { plugins: { local: { rules: { check: rule } } }, rules: { 'local/check': 'error' } }).map(result => result.messageId);
for (const [rule, message, invalid, valid] of [
  [streams, 'bareStream', "fs['createWriteStream']('out')", "const file=fs['createReadStream']('in'); file.destroy()"],
  [streams, 'bareStream', "import {createReadStream as open} from 'node:fs'; open(path)", 'function open(){} open(path)'],
  [timers, 'bareTimer', "globalThis['setInterval'](beat,1000)", 'const timer=globalThis.setInterval(beat,1000);clearInterval(timer)'],
  [timers, 'rejectTimerInPromise', "import {setTimeout as later} from 'node:timers';new Promise((resolve,reject)=>later(reject,1))", "import {setTimeout as later} from 'node:timers/promises'; await later(1)"],
  [wrappers, 'noPassthroughWrapper', "function run(arg){return _run(arg)} import {run as _run} from './other.mjs'", "import {run as _run} from './other.mjs';function run(arg){return _run(change(arg))}"],
  [markdown, 'violation', 'import {safeReply as send} from "./telegram.mjs";send(ctx,`bad ${branch}`)', 'safeReply(ctx,`good ${escapeMarkdown(branch)}`)'],
  [sends, 'unsafeSend', "ctx['reply'](text,{parse_mode:'Markdown'})", "ctx['reply'](text)"],
  [sends, 'unsafeFormattedHelper', "ctx['replyWithHTML'](text)", "safeReply(ctx,text,{parse_mode:'HTML'})"],
  [paginate, 'missingPaginate', "'gh" + "  api repos/o/r/issues/9/sub_issues'", "'gh" + " api repos/o/r/issues/9/sub_issues --paginate'"],
  [paginate, 'missingPaginate', "'gh" + " api repos/o/r/issues/9/dependencies/blocked_by'", "'gh" + " api repos/o/r/issues/9/dependencies/blocked_by -X POST'"],
  [publication, 'unsanitizedOutput', "spawn('gh',['issue','close','1','--comment',raw])", "spawn('gh',['issue','close','1','--comment',sanitizeForPublication(raw)])"],
  [publication, 'unsanitizedOutput', "cli['exec'](`gh pr comment 2 --body=${raw}`)", "cli['exec'](`gh pr comment 2 --body=${sanitizeForPublication(raw)}`)"],
]) {
  test('lint rejects ' + message + ' for ' + invalid, () => {
    assert.deepEqual(lint(rule, invalid), [message]);
    assert.deepEqual(lint(rule, valid), []);
  });
}

test('local parameters shadow import aliases', () => {
  assert.deepEqual(lint(wrappers, "import {run as _run} from './other.mjs'; function outer(_run){function run(arg){return _run(arg)}}"), []);
  assert.deepEqual(lint(streams, "import {createReadStream as open} from 'node:fs';function run(open){open(path)}"), []);
});
