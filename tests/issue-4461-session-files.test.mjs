/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { renameLogToSessionId } from '../src/lib/sessions/log-rename.mjs';
import { findProcessesInDirectory, logProcessesSurvivingSession } from '../src/lib/sessions/survivors.mjs';
import { writeDevelopmentLogArtifacts } from '../src/lib/github/logs/development-log.mjs';
import { resolveLogPath } from '../src/lib/telegram/commands/telegram-log-command.mjs';
import { resolveSessionConsoleLogPath } from '../src/lib/router/logs.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hive-4461-session-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const repositoryPath = join(dir, 'work');
  await mkdir(repositoryPath);
  const logFile = join(repositoryPath, 'current.log');
  await writeFile(logFile, 'current');
  let current = logFile;
  return {
    dir,
    repositoryPath,
    logFile,
    options: {
      getLogFile: () => current,
      setLogFile: next => {
        current = next;
      },
    },
  };
}
test('a resumed session cannot replace existing evidence or redirect the running log', async t => {
  const { repositoryPath, logFile, options } = await fixture(t);
  const existing = join(repositoryPath, 'previous.log');
  await writeFile(existing, 'previous');
  const result = await renameLogToSessionId({ ...options, sessionId: 'previous' });
  assert.equal(result.ok, false);
  assert.equal(options.getLogFile(), logFile);
  assert.equal(await readFile(existing, 'utf8'), 'previous');
  assert.equal(await readFile(logFile, 'utf8'), 'current');
});
test('failed accessor updates and diagnostic sinks preserve the active log', async t => {
  const { logFile, options } = await fixture(t);
  const fail = () => {
    throw new Error('unavailable');
  };
  const result = await renameLogToSessionId({ ...options, sessionId: 'other', setLogFile: fail, log: fail });
  assert.equal(result.ok, false);
  assert.equal(await readFile(logFile, 'utf8'), 'current');
  assert.equal((await renameLogToSessionId({ ...options, sessionId: 'second', log: fail })).ok, true);
  assert.equal(await readFile(options.getLogFile(), 'utf8'), 'current');
});
test('session IDs must be single path components across renaming, publication and console lookup', async t => {
  const { dir, repositoryPath, logFile, options } = await fixture(t);
  const sessionId = '../outside';
  await writeFile(join(dir, 'outside.log'), 'unrelated');
  assert.equal((await renameLogToSessionId({ ...options, sessionId })).ok, false);
  assert.equal(await readFile(join(dir, 'outside.log'), 'utf8'), 'unrelated');
  await assert.rejects(writeDevelopmentLogArtifacts({ repositoryPath, logFile, sessionId }), /session/i);
  assert.equal(resolveLogPath({ statusResult: { uuid: sessionId } }), null);
  assert.equal(resolveSessionConsoleLogPath({ sessionId }), null);
  assert.equal(resolveSessionConsoleLogPath({ sessionId: 'known', backend: '../other' }), null);
});
test('session publication refuses symlink sources and output directories', async t => {
  const { dir, repositoryPath, logFile } = await fixture(t);
  await symlink(logFile, join(repositoryPath, 'previous.log'));
  await assert.rejects(writeDevelopmentLogArtifacts({ repositoryPath, logFile, sessionId: 'previous' }));
  const other = join(dir, 'other');
  await mkdir(other);
  await symlink(repositoryPath, join(other, 'dev'));
  await assert.rejects(writeDevelopmentLogArtifacts({ repositoryPath: other, logFile, sessionId: 'example' }));
});
test('a failed process scan cannot justify a clean session and verbose commands are redacted', async t => {
  const { dir } = await fixture(t);
  const messages = [];
  const opts = { tempDir: dir, argv: { verbose: true }, log: async message => messages.push(message) };
  await logProcessesSurvivingSession({ ...opts, find: args => findProcessesInDirectory({ ...args, procRoot: join(dir, 'absent') }) });
  assert.match(messages.join(' '), /Could not list/);
  const canary = 'ghp_' + 'Z'.repeat(36);
  await logProcessesSurvivingSession({ ...opts, find: async () => [{ pid: 7, command: 'run --token=' + canary }] });
  assert.ok(!messages.join(' ').includes(canary));
});

test('partial process visibility preserves known survivors without reporting a clean scan', async t => {
  const { dir } = await fixture(t);
  const messages = [];
  const result = await logProcessesSurvivingSession({
    tempDir: dir,
    argv: { verbose: true },
    log: async message => messages.push(message),
    find: async ({ onUnavailable }) => {
      onUnavailable(new Error('denied'));
      return [{ pid: 76, command: 'sleep 30' }];
    },
  });
  assert.equal(result[0].pid, 76);
  assert.match(messages.join(' '), /Could not list.*sleep 30/);
  assert.doesNotMatch(messages.join(' '), /No processes/);
});

test('runtime labels cannot add a second line to the session comment or expose credentials', async () => {
  const { resolveSessionRuntime } = await import('../src/lib/sessions/runtime-provenance.mjs');
  const canary = 'ghp_' + 'Z'.repeat(36);
  const { line } = await resolveSessionRuntime({ env: {}, model: 'formal-ai', tool: canary, versionImpl: async () => '1.2.3', probeImpl: async () => '3.2.1`\nCloses #999' });
  assert.match(line, /1\.2\.3/);
  assert.doesNotMatch(line, /\n|Closes|ghp_/);
});
