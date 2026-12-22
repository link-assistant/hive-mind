// node experiments/issue-4421/render.mjs /path/to/baseline > comparison.html
// Use the same terminal event and capture real PR edits without posting to GitHub.
import process from 'node:process';
import console from 'node:console';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

async function render(root) {
  const load = name => import(pathToFileURL(resolve(root, 'src', name + '.lib.mjs')));
  const { recoveryLifecycleCallback } = await load('session-recovery-lifecycle');
  const { announceKillOnPullRequest, KILL_CAUSE_OUT_OF_MEMORY } = await load('session-monitor.kill-sections');
  const { startKillRecoverySession } = await load('session-kill-resume');
  const { DEFAULT_SESSION_KILL_RESUME_ATTEMPTS: maxAttempts } = await load('session-kill-policy');
  const pullRequestUrl = 'https://github.com/o/r/pull/58';
  const sessionName = 'first-recovery';
  const sessionInfo = {
    startTime: new Date(0),
    command: 'solve',
    isolationBackend: 'screen',
    logPath: null,
    args: [pullRequestUrl, '--attach-logs'],
    killRecoveryAttempts: 1,
    killRecoveryResumed: true,
    recoveryLifecycle: { kind: 'container', phase: 'running', attempt: 1, commentUrl: pullRequestUrl + '#issuecomment-1' },
  };
  const cards = new Map([[1, 'running']]);
  const events = [];
  let title;
  const runCommand = async (_, args) => {
    const patch = args.includes('--input');
    const id = patch ? Number(args[1].split('/').at(-1)) : cards.size + 1;
    const payload = await readFile(args[args.indexOf(patch ? '--input' : '--body-file') + 1], 'utf8');
    cards.set(id, patch ? JSON.parse(payload).body : payload);
    return { code: 0, stdout: pullRequestUrl + '#issuecomment-' + id };
  };
  const context = { sessionInfo, sessionName, pullRequestUrl };
  const result = await startKillRecoverySession({
    ...context,
    plan: { shouldResume: true, attempt: 2, maxAttempts, command: { args: sessionInfo.args } },
    runner: { generateSessionId: () => 'second-recovery', executeWithIsolation: async () => ({ success: true }) },
    trackSession: () => {},
    sleep: async () => {},
    resolveFreshCommand: async () => null,
    onLifecycle: recoveryLifecycleCallback({ ...context, previousExitCode: 137, previousCause: 'Out of memory', options: { runCommand }, logEvent: (_, event) => events.push(event) }),
  });
  assert.equal(result.resumed, true);
  sessionInfo.logPath = '/fixture/4421/session.log';
  await announceKillOnPullRequest({
    ...context,
    runCommand,
    exitCode: 137,
    diagnosis: { cause: KILL_CAUSE_OUT_OF_MEMORY },
    resumed: true,
    attempt: 2,
    maxAttempts,
    attachLog: async options => {
      title = options.customTitle;
      return true;
    },
  });
  const ended = events.find(event => event.attempt === 1 && event.outerTerminal);
  const lines = [...cards.values()].flatMap(body => body.split('\n').filter(line => /^(?:⚠|🔄|This attempt exited|Reason:)/u.test(line)));
  return { title, lines, phase: ended?.phase || 'running', exitCode: ended?.exitCode ?? null, cards: cards.size };
}
const before = await render(process.argv[2]);
const after = await render('.');
assert.equal(before.cards, 1);
assert.equal(before.exitCode, null);
assert.equal(after.cards, 2);
assert.equal(after.exitCode, 137);
assert.equal(after.phase, 'superseded');
assert.match(after.title, /⚠️.*OOM/);
assert.match(after.lines.join('\n'), /⚠️ Working session restarted/);
const panel = (label, result) => `<section><h2>${label}</h2><h3>Last recorded state of recovery 1</h3><div>${result.phase} · exit ${result.exitCode ?? 'unknown'}</div><h3>Previous log comment</h3><div>${result.title}</div><h3>Recovery comments · ${result.cards} visible</h3><div>${result.lines.join('\n')}</div></section>`;
console.log(`<!doctype html><meta charset="utf-8"><title>Repeated OOM handoff</title><style>body{background:#f5f7fb;color:#142642;font:16px/1.5 system-ui;margin:32px}h1{font-size:23px;margin:0}h2{font-size:18px}h3{font-size:14px;color:#465675;margin:14px 0 6px}main{display:grid;grid-template-columns:1fr 1fr;gap:32px}div{white-space:pre-line;background:white;padding:14px;border:1px solid #dfe4ea;border-left:4px solid #af6523;border-radius:8px}section+section div{border-left-color:#13816e}</style><h1>Second OOM kill · lifecycle and pull request excerpts</h1><main>${panel('Before', before)}${panel('After', after)}</main>`);
