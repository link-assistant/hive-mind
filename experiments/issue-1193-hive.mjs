// Run real Hive discovery with fixture GitHub responses. Never start an agent.
import process from 'node:process';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '../src/orchestrator/lib/server.mjs';
import { clientFor } from '../src/orchestrator/lib/client.mjs';

const dir = await mkdtemp(join(tmpdir(), 'hive-discovery-'));
const repo = 'https://github.com/example/project';
const issues = [1, 2].map(number => ({ number, title: 'test', url: `${repo}/issues/${number}`, createdAt: '2025-01-01T00:00:00Z' }));
await writeFile(
  join(dir, 'gh'),
  `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$1 $2" in
  "issue list") echo '${JSON.stringify(issues)}' ;;
  "issue view") echo '${JSON.stringify({ ...issues[0], state: 'OPEN' })}' ;;
  "api -X") echo '{"items":[],"total_count":0}' ;;
  "api graphql") echo '{"data":{"repo0":{"nameWithOwner":"example/project","isArchived":false}}}' ;;
  *) echo '[]' ;;
esac
`,
  { mode: 0o700 }
);
process.env.PATH = dir + ':' + process.env.PATH;
process.env.HIVE_MIND_GITHUB_API_DELAY_MS = '1';
process.env.HIVE_MIND_MERGED_PR_SWEEPER_STATE = join(dir, 'sweeper.json');
const service = await serve({ port: 0, queueOptions: { autoStart: false } });
try {
  const client = clientFor(service.address);
  const hive = await client.enqueue('hive', { args: [repo, '--all-issues', '--max-issues', '1', '--no-respect-issue-relations', '--once', '--skip-tool-connection-check', '--no-sentry', '--tool', 'codex', '--log-dir', dir], mode: 'bulk' });
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if ((await client.task(hive.id)).status !== 'running') break;
  }
  assert.equal((await client.task(hive.id)).status, 'completed');
  assert.equal(service.queue.queue.length, 1);
  assert.equal(service.queue.queue[0].tool, 'codex');
  assert.equal(service.queue.queue[0].url, issues[0].url);
  const calls = await readFile(join(dir, 'calls'), 'utf8');
  assert.match(calls, /^issue view 1 --repo example\/project --json url,number,state$/m);
  assert.match(calls, /query CheckArchivedStatus/);
  const log = (await readdir(dir)).find(name => name.startsWith('hive-') && name.endsWith('.log'));
  const text = await readFile(join(dir, log), 'utf8');
  assert.match(text, /Submitted: 1/);
  assert.doesNotMatch(text, /Issues with solution drafts/);
  assert.ok(!service.queue.queue[0].args.some(arg => arg.startsWith('--use-orchestrator')));
} finally {
  service.close();
  await rm(dir, { recursive: true, force: true });
}
