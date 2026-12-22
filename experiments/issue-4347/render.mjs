// Render the real Telegram completion sections from two local source trees.
// Usage: node experiments/issue-4347/render.mjs /path/to/baseline > comparison.html
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

async function render(root) {
  const { buildKillCompletionSections } = await import(pathToFileURL(resolve(root, 'src/lib/sessions/monitor/kill-sections.mjs')));
  const result = await buildKillCompletionSections({
    sessionName: 'survived',
    sessionInfo: { oomEventObservedAt: '2026-12-17T14:55:14.960Z', logPath: '/fixture/4347.log' },
    exitCode: 0,
    status: 'executed',
    statusResult: { oomKilled: true, cgroupMemory: { oomEvents: 3, oomKills: 2 } },
    pullRequestState: { merged: false },
    readFile: async () => 'Reason: exitCode=0; cgroup OOM kill first observed at 2026-12-17T14:54:56.000Z\n',
  });
  // Exclude machine-specific post-mortem samples from the comparison.
  return result.sections
    .join('\n\n')
    .split('\n')
    .filter(line => /completed|recovered from|diagnostics|observed|Cause:|Event:|No recovery/i.test(line))
    .join('\n');
}
const before = await render(process.argv[2]);
const after = await render('.');
assert.match(before, /recovered from out of memory/i);
assert.match(after, /No recovery was needed/);
assert.doesNotMatch(after, /recovered from out of memory|Cause:/i);
const panel = (label, text) =>
  '<section><h2>' +
  label +
  '</h2><article>' +
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replace(/\*([^*]+)\*/g, '<b>$1</b>') +
  '</article></section>';
console.log('<!doctype html><meta charset="utf-8"><title>Telegram completion excerpts</title><style>body{background:#edf3f7;color:#17283b;font:17px/1.5 system-ui;margin:30px}h1{font-size:23px;margin:0}h2{font-size:15px;color:#425875}main{display:grid;grid-template-columns:1fr 1fr;gap:24px}article{white-space:pre-line;background:white;padding:22px;border-radius:14px;overflow-wrap:anywhere;border-top:4px solid #b05c28}section+section article{border-color:#168169}</style><h1>Telegram completion excerpts · exit 0 · two cgroup OOM kills</h1><main>' + panel('Before', before) + panel('After', after) + '</main>');
