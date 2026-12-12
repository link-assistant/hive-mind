/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { resolveCleanupLogPaths } from '../src/cleanup.lib.mjs';
import { classifyTaskFailure } from '../src/task-failure-signature.lib.mjs';
import { runHiveModels } from '../src/hive-models.lib.mjs';
import { mergeArgsWithOverrides } from '../src/args-overrides.lib.mjs';
import { createSessionStore, readLaunchFailedEvents } from '../src/session-store.lib.mjs';
import { groupTaskFailures, groupTaskFailuresBySignature, inspectTasks } from '../src/hive-manager/task/lib/inspection.mjs';
import { SolveQueue } from '../src/telegram-solve-queue.lib.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(new URL('..', import.meta.url).pathname);

async function makeTempDir(t, prefix = 'hive-4271-cli-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('resolveCleanupLogPaths places cleanup logs in ~/.hive-mind/logs (never scriptDir)', () => {
  const paths = resolveCleanupLogPaths({ homeDir: '/home/box', tmpDir: '/tmp', env: {}, timestamp: '2026-12-10' });
  assert.equal(paths.primaryDir, '/home/box/.hive-mind/logs');
  assert.equal(paths.primaryPath, '/home/box/.hive-mind/logs/cleanup-2026-12-10.log');
  assert.equal(paths.fallbackPath, '/tmp/cleanup-2026-12-10.log');

  const customState = resolveCleanupLogPaths({ homeDir: '/home/box', tmpDir: '/tmp', env: { HIVE_MIND_STATE_DIR: '/var/lib/hive' }, timestamp: 't' });
  assert.equal(customState.primaryPath, '/var/lib/hive/logs/cleanup-t.log');
});

test('hive-manager tasks <action> --help and deploy --dry-run cover all actions and tool mounts', async () => {
  const cli = path.join(repoRoot, 'src/hive-manager/cli.sh');
  const statusHelp = await execFileAsync('bash', [cli, 'tasks', 'status', '--help']);
  assert.match(statusHelp.stdout, /Usage: hive-manager tasks status/u);

  const tasksHelp = await execFileAsync('bash', [cli, 'tasks', '--help']);
  assert.match(tasksHelp.stdout, /lifecycle/u);

  const dryRun = await execFileAsync('bash', [cli, 'deploy', '--dry-run', '--setup', 'apply']);
  for (const mountTarget of ['/home/box/.gemini', '/home/box/.gemini/antigravity-cli', '/home/box/.config/antigravity', '/home/box/.qwen', '/home/box/.local/share/link-assistant-agent', '/home/box/.config/link-assistant-agent', '/home/box/.local/share/opencode', '/home/box/.config/opencode']) {
    assert.ok(dryRun.stdout.includes(`target=${mountTarget}`), `deploy apply missing mount for ${mountTarget}`);
  }
  const geminiIndex = dryRun.stdout.search(/target=\/home\/box\/\.gemini(?:['"\s\\]|$)/u);
  const antigravityIndex = dryRun.stdout.indexOf('target=/home/box/.gemini/antigravity-cli');
  assert.ok(geminiIndex !== -1 && antigravityIndex !== -1 && geminiIndex < antigravityIndex);
});

test('hive-manager backup selection accepts all tool providers', async () => {
  const selectionPath = path.join(repoRoot, 'src/hive-manager/backup/selection.py');
  const script = `import importlib.util, json
spec = importlib.util.spec_from_file_location('selection', ${JSON.stringify(selectionPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print(json.dumps(sorted(mod.PROVIDERS.keys())))`;
  const { stdout } = await execFileAsync('python3', ['-B', '-c', script]);
  assert.deepEqual(JSON.parse(stdout), ['agent', 'antigravity', 'claude', 'codex', 'gemini', 'opencode', 'qwen']);
});

test('solveFailureSignature recognizes subscription/access unavailable errors', () => {
  const log = ['[2026-12-10T10:00:00.000Z] [ERROR] ⚠️ SUBSCRIPTION/ACCESS UNAVAILABLE — CLAUDE: Organization subscription disabled', 'CLAUDE stopped: Organization subscription disabled [oauth_org_not_allowed] — Your organization has disabled Claude subscription access', '[2026-12-10T10:00:01.000Z] [ERROR] ❌ CLAUDE execution failed with Your organization has disabled Claude subscription access'].join('\n');
  assert.equal(classifyTaskFailure({ exitCode: 1 }, log), 'subscription-oauth-org-not-allowed');
});

test('runHiveModels avoids repeating failed router discovery across subsequent tools', async () => {
  const seenRouterFlags = [];
  const logs = [];
  const code = await runHiveModels([], {
    env: {},
    log: line => logs.push(line),
    error: () => {},
    freshness: async () => ({ status: 'skipped', reason: 'test' }),
    loadCatalogue: async ({ tool, env }) => {
      seenRouterFlags.push([tool, env.HIVE_MIND_MODELS_ROUTER ?? 'enabled']);
      return {
        tool,
        default: 'm1',
        bundledAndLive: [],
        liveOnly: [],
        bundledOnly: [{ id: 'm1', label: null, aliases: [], sources: [], services: [], spec: null }],
        counts: { bundled: 1, live: 0, bundledAndLive: 0, liveOnly: 0, bundledOnly: 1 },
        catalogue: { router: { available: false, reason: 'Docker mount backing could not be verified' } },
      };
    },
  });
  assert.equal(code, 0);
  assert.equal(seenRouterFlags[0][1], 'enabled');
  for (const [, state] of seenRouterFlags.slice(1)) {
    assert.equal(state, '0');
  }
});

test('mergeArgsWithOverrides deduplicates repeated override flags cleanly', () => {
  const merged = mergeArgsWithOverrides(['https://github.com/a/b/issues/1', '--isolation', 'screen', '--verbose'], ['--isolation', 'docker', '--attach-logs', '--isolation', 'docker']);
  assert.deepEqual(merged, ['https://github.com/a/b/issues/1', '--verbose', '--isolation', 'docker', '--attach-logs']);
});

test('pinned start-command persists container removal and retains the first observed timestamp', async t => {
  const dir = await makeTempDir(t);
  const formatter = path.join(dir, 'src/lib/status-formatter.js');
  await fs.mkdir(path.dirname(formatter), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), '{"version":"0.46.0"}');
  await fs.writeFile(
    formatter,
    `
module.exports = function listExecutions(store, observedAt) {
  const pause = { persistPauseReconciliation() {} };
  const persistContainerRemoval = (store, record, prepared) => {
    if (!record.containerRemovedObservedAt) store.containerRemovedObservedAt = prepared.containerRemovedObservedAt;
  };
  const all = [{ containerRemovedObservedAt: store.containerRemovedObservedAt }];
  return all.map((record) => {
          const prepared = { containerRemovedObservedAt: record.containerRemovedObservedAt ?? observedAt };
          pause.persistPauseReconciliation(store, prepared);
          return prepared;
  });
};
`
  );
  const patch = path.join(repoRoot, 'scripts/patch-start-command-list.mjs');
  const readTwice = async () => {
    const source = `const list = require(process.argv[1]); const store = {}; console.log(JSON.stringify([list(store, 1), list(store, 2)]));`;
    const { stdout } = await execFileAsync(process.execPath, ['-e', source, formatter]);
    return JSON.parse(stdout).map(([record]) => record.containerRemovedObservedAt);
  };
  assert.deepEqual(await readTwice(), [1, 2]);
  await execFileAsync(process.execPath, [patch, dir]);
  assert.deepEqual(await readTwice(), [1, 1]);
  await execFileAsync(process.execPath, [patch, dir]);
  assert.deepEqual(await readTwice(), [1, 1]);
});

test('launch-failed session events surface in readLaunchFailedEvents, task reports, and SolveQueue hydration', async t => {
  const dir = await makeTempDir(t);
  const store = createSessionStore({ dir });
  store.persist('session-1', { url: 'https://github.com/a/b/issues/42', tool: 'codex', isolationBackend: 'docker', startTime: new Date('2026-12-10T01:00:00Z') });
  store.remove('session-1', { status: 'launch-failed', reason: 'Docker mount backing failed API_TOKEN=secret_token_value' });
  await store.flush();

  const events = await readLaunchFailedEvents({ dir });
  assert.equal(events.length, 1);
  assert.equal(events[0].sessionName, 'session-1');
  assert.equal(events[0].tool, 'codex');
  assert.equal(events[0].url, 'https://github.com/a/b/issues/42');
  assert.doesNotMatch(events[0].reason, /secret_token_value/u);

  const syntheticTasks = events.map(event => ({
    uuid: event.sessionName,
    session: event.sessionName,
    status: 'launch-failed',
    exitCode: null,
    exitReason: event.reason,
    startTime: event.startTime,
    endTime: event.ts,
    options: { isolated: event.isolationBackend, tool: event.tool },
  }));
  const inspected = inspectTasks(syntheticTasks);
  assert.deepEqual(inspected.counts, { running: 0, paused: 0, succeeded: 0, failed: 1, unknown: 0 });
  assert.equal(inspected.failures[0].id, 'session-1');

  const grouped = groupTaskFailures(syntheticTasks);
  assert.equal(grouped.groups[0].kind, 'Launch failure (pre-container)');

  const bySig = await groupTaskFailuresBySignature(syntheticTasks);
  assert.equal(bySig.groups[0].signature, 'docker-mount-backing');

  await fs.writeFile(
    path.join(dir, '$'),
    `#!/bin/sh
case "$*" in
  *--running*) printf '{"count":0,"executions":[]}\\n' ;;
  *json*) printf '{"count":1,"executions":[{"uuid":"tracked","status":"executed"}]}\\n' ;;
  *text*) printf 'Executions\\n==========\\nCount: 0\\n' ;;
  *) printf 'executions\\n  count 0\\n  records ()\\n' ;;
esac
`,
    { mode: 0o700 }
  );
  const taskList = async (...args) => {
    const { stdout } = await execFileAsync('bash', [path.join(repoRoot, 'src/hive-manager/cli.sh'), 'tasks', 'list', ...args], { env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, HIVE_MIND_STATE_DIR: dir } });
    assert.doesNotMatch(stdout, /secret_token_value/u);
    return stdout;
  };
  const listed = JSON.parse(await taskList('--output-format', 'json'));
  assert.equal(listed.count, 2);
  assert.equal(listed.executions[0].uuid, 'tracked');
  assert.equal(listed.executions[1].uuid, 'session-1');
  assert.equal(listed.executions[1].status, 'launch-failed');
  assert.deepEqual(JSON.parse(await taskList('--running', '--output-format', 'json')), { count: 0, executions: [] });
  assert.match(await taskList('--output-format=text'), /Count: 1[\s\S]*UUID: +session-1[\s\S]*Status: +launch-failed/u);
  assert.match(await taskList(), / {2}count 1\n {2}records\n {4}session-1\n[\s\S]* {6}status launch-failed/u);

  const queue = new SolveQueue({ autoStart: false });
  const hydrated = await queue.hydrateRecentFailures({ dir });
  assert.equal(hydrated, 1);
  assert.equal(queue.failed.length, 1);
  assert.equal(queue.failed[0].tool, 'codex');
  // Calling hydrateRecentFailures a second time is idempotent.
  assert.equal(await queue.hydrateRecentFailures({ dir }), 0);
  queue.stop();
});
