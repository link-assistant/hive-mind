/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setImmediate as tick } from 'node:timers/promises';
import { xClient } from '../src/x-bot/lib/api.mjs';
import { commandParser } from '../src/x-bot/lib/commands.mjs';
import { openPoller } from '../src/x-bot/lib/poller.mjs';
import { clientFor } from '../src/orchestrator/lib/client.mjs';

const botId = '123';
const env = { X_BOT_ID: botId, X_BOT_USERNAME: 'Bot', X_ALLOWED_USERS: '45,67', X_ALLOWED_REPOS: 'owner/repo, team/*' };
const parse = commandParser(env);
const issue = 'https://github.com/Owner/Repo/issues/42';
const sinceId = '1900000000000000000';
const command = (id, author = '45') => ({ id, author_id: author, text: '@bot solve https://t.co/a', entities: { urls: [{ url: 'https://t.co/a', expanded_url: issue }] } });
const exec = promisify(execFile);

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'x-bot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('only the summoned command and its exact expanded issue or PR are accepted', () => {
  const mention = command('1');
  assert.equal(parse(mention), issue);
  const pr = 'https://github.com/team/project/pull/456';
  assert.equal(parse({ ...mention, text: `@Bot solve ${pr}?a=b#c` }), pr);
  for (const text of ['hello', '@other solve https://t.co/a', '@bot solve https://t.co/b', '@bot solve https://t.co/a --tool codex', '@bot solve https://github.com/team/project', '@bot solve https://github.com/team/../issues/1', `@Bot solve ${pr}/files`, `@Bot solve ${issue.replace('github.com', 'github.com.example.com')}`, `@Bot solve ${issue.replace('Repo', 'other')}`, `@Bot solve ${issue.replace('42', '0')}`]) {
    assert.equal(parse({ ...mention, text }), null, text);
  }
  for (const author of [botId, '99', undefined]) assert.equal(parse({ ...mention, author_id: author }), null);
  assert.throws(() => commandParser({ ...env, X_ALLOWED_USERS: ',' }), /allowlist/);
});

test('outgoing payloads are fixed plain text, never arbitrary strings, domains or links', async () => {
  const posts = [];
  const x = xClient({ botId, token: 'test' }, async (url, init) => {
    assert.equal(url, 'https://api.x.com/2/tweets');
    assert.equal(init.method, 'POST');
    posts.push(JSON.parse(init.body));
    return globalThis.Response.json({ data: { id: '2', text: posts.at(-1).text } });
  });
  for (const status of ['running', 'queued', 'completed https://github.com', 'example.com', 'http://example.org']) await assert.rejects(x.reply('1', status));
  await assert.rejects(x.reply('example.org', 'completed'));
  for (const status of ['completed', 'failed', 'cancelled']) await x.reply('1', status);
  assert.deepEqual(
    posts,
    ['Solve finished', 'Solve failed', 'Solve cancelled'].map(text => ({ text, reply: { in_reply_to_tweet_id: '1' } }))
  );
});

test('paginated mentions use the saved cursor on restart and respect persistent per-author cooldowns', async t => {
  const directory = await temp(t);
  const first = '1900000000000000001';
  const last = '1900000000000000003';
  const pages = [{ data: [{ id: last, text: 'ignore' }, command('1900000000000000002')], meta: { next_token: 'next' } }, { data: [command(first)] }, { data: [command('1900000000000000004')] }, { data: [command('1900000000000000005')] }];
  const reads = [];
  const replies = [];
  const x = xClient({ botId, token: 'test' }, async (url, init) => {
    if (init.method === 'POST') {
      replies.push(JSON.parse(init.body));
      throw new Error('lost response');
    }
    assert.equal(url.origin + url.pathname, 'https://api.x.com/2/users/123/mentions');
    assert.equal(init.headers.Authorization, 'Bearer test');
    assert.equal(url.searchParams.get('tweet.fields'), 'entities,author_id');
    assert.equal(url.searchParams.has('expansions'), false);
    reads.push([url.searchParams.get('since_id'), url.searchParams.get('pagination_token')]);
    return globalThis.Response.json(pages.shift());
  });
  let time = Date.now();
  const jobs = [];
  const client = {
    enqueue: async (...args) => {
      jobs.push(args);
      return { id: String(jobs.length) };
    },
    task: async () => ({ status: reads.length === 2 ? 'running' : 'completed', message: 'github.com', url: issue }),
  };
  const poll = async () => {
    const bot = await openPoller({ directory, botId, x, parse, sinceId, now: () => time, connect: () => client });
    try {
      await bot.poll();
    } finally {
      await bot.close();
    }
  };
  await poll();
  assert.deepEqual(jobs, [['solve', { issueUrl: issue }]]);
  assert.deepEqual(replies, []);
  await poll();
  assert.equal(jobs.length, 1);
  time += 3600000;
  await poll();
  assert.equal(jobs.length, 2);
  assert.deepEqual(reads, [
    [sinceId, null],
    [sinceId, 'next'],
    [last, null],
    ['1900000000000000004', null],
  ]);
  assert.deepEqual(
    replies.map(post => post.reply.in_reply_to_tweet_id),
    [first, '1900000000000000005']
  );
  assert.ok(replies.every(post => post.text === 'Solve finished'));
});

test('dry run previews without writes, live poll follows a real LINO solve to completion', { timeout: 15000 }, async t => {
  const { serve } = await import('../src/orchestrator/lib/server.mjs');
  const directory = await temp(t);
  const replies = [];
  const x = { mentions: async cursor => (cursor === '1' ? [command('2')] : []), reply: async (...args) => replies.push(args) };
  const logs = [];
  const options = { directory, x, parse, botId, sinceId: '1', log: message => logs.push(message) };
  const preview = await openPoller({ ...options, dryRun: true, connect: () => assert.fail() });
  await preview.poll();
  await preview.close();
  assert.match(logs[0], /would enqueue .*issues\/42.*Solve finished/);
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  const service = await serve({
    port: 0,
    execute: async item => {
      started.resolve(item);
      await done.promise;
      item.exitCode = 0;
      return { success: true, sessionId: item.id };
    },
  });
  t.after(service.close);
  service.queue.canStartCommand = async () => ({ canStart: true });
  const bot = await openPoller({ ...options, connect: () => clientFor(service.address) });
  t.after(bot.close);
  await bot.poll();
  assert.deepEqual(replies, []);
  service.queue.ensureConsumerRunning();
  const item = await started.promise;
  assert.equal(item.url, issue);
  done.resolve();
  await tick();
  await bot.poll();
  await bot.poll();
  assert.deepEqual(replies, [['2', 'completed']]);
});

test('the CLI is opt-in and accepts .env and .lenv configuration offline', { timeout: 12000 }, async t => {
  const cwd = await temp(t);
  const run = (...args) => exec(process.execPath, [resolve('src/cli/x-bot.mjs'), ...args], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true' } });
  assert.match((await run('--help')).stdout, /Experimental.*Proof of Concept/);
  assert.match((await run()).stdout, /Disabled/);
  await writeFile(join(cwd, '.env'), 'X_BOT_ENABLED=true\nX_ACCESS_TOKEN=test\nX_BOT_ID=123\nX_BOT_USERNAME=Bot\n');
  await writeFile(join(cwd, '.lenv'), 'X_BOT_USERNAME: Bot\nX_USE_ORCHESTRATOR: "worker:8080"\nX_ALLOWED_USERS: 45,67\n');
  await run('--use-orchestrator', 'worker:8080', '--check-config');
  await assert.rejects(run('--poll-interval', '0', '--check-config'), /Invalid X polling interval/);
  await writeFile(join(cwd, '.lenv'), 'X_ALLOWED_USERS: 45,67\nX_USE_ORCHESTRATOR: worker:8080\n');
  await assert.rejects(run('--check-config'), /Invalid or unreadable .lenv/);
});

test('manager previews the opted-in client and keeps custom commands independent', { timeout: 8000 }, async t => {
  const dir = await temp(t);
  const path = join(dir, 'bots.env');
  const preview = async (...extra) => (await exec('bash', ['src/hive-manager/cli.sh', 'deploy', '--local', '--variant', 'dind', '--env-file', path, '--dry-run', 'apply', ...extra], { env: { ...process.env, HOME: dir } })).stdout;
  await writeFile(path, 'X_BOT_ENABLED=false\n');
  assert.doesNotMatch(await preview(), /hive-x-bot/);
  await writeFile(path, 'X_BOT_ENABLED=true\n');
  assert.match(await preview(), /X_USE_ORCHESTRATOR=local[\s\S]*hive-telegram-bot\nExperimental sidecar: hive-x-bot/);
  await writeFile(path, 'X_BOT_ENABLED=true\nHIVE_MIND_MASTER=orchestrator\n');
  assert.match(await preview(), /Startup executable: orchestrator\nExperimental sidecar: hive-x-bot/);
  assert.doesNotMatch(await preview('--', 'sleep', 'infinity'), /hive-x-bot/);
});

test('manager supervisor isolates credentials and restarts the X process independently', { timeout: 5000 }, async t => {
  const dir = await temp(t);
  const manager = await readFile('src/hive-manager/cli.sh', 'utf8');
  const supervisor = manager.match(/^run_with_x_bot\(\) \{[\s\S]*?^\}/m)[0];
  // Fail the second delay. Cap the fixture at three launches even if the
  // supervisor regresses and ignores the failure.
  const script = `${supervisor.replace('while true; do', 'for attempt in 1 2 3; do')}
    sleep() { [[ $attempt == 1 ]]; }
    hive-x-bot() { echo "X $X_ACCESS_TOKEN \${TELEGRAM_BOT_TOKEN:-none}"; }
    run_with_x_bot bash -c 'echo "Primary $TELEGRAM_BOT_TOKEN \${X_ACCESS_TOKEN:-none}"'`;
  const { stdout } = await exec('bash', ['-c', script], { cwd: dir, env: { ...process.env, X_ACCESS_TOKEN: 'client', TELEGRAM_BOT_TOKEN: 'primary' } });
  assert.deepEqual(stdout.trim().split('\n').sort(), ['Primary primary none', 'X client none', 'X client none']);
});

test('a paid write needs a matching ID and text without a partial error and is never repeated', async () => {
  for (const payload of [{}, { errors: [{}], data: { id: '2', text: 'Solve finished' } }, { data: { id: '3', text: 'stale' } }, { data: { text: 'Solve finished' } }]) {
    let calls = 0;
    const client = xClient({ botId, token: 'test' }, async () => {
      calls++;
      return globalThis.Response.json(payload);
    });
    await assert.rejects(client.reply('1', 'completed'), /unconfirmed/);
    assert.equal(calls, 1);
  }
});
test('malformed X pages and conflicting link expansions cannot advance a task', async () => {
  for (const page of [{}, { errors: { message: 'denied' }, data: [] }, { data: [null] }, { data: [], meta: { next_token: 45 } }]) {
    const client = xClient({ botId, token: 'test' }, async () => globalThis.Response.json(page));
    await assert.rejects(client.mentions('1'), /Invalid X/);
  }
  const mention = command('2');
  mention.entities.urls.push({ ...mention.entities.urls[0], expanded_url: issue + '2' });
  assert.equal(parse(mention), null);
  assert.equal(parse({ ...mention, text: 5 }), null);
});
