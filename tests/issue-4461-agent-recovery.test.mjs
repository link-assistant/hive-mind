/** @hive-mind-test-suite default,pr-essential */
import { promises as fs } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { repairCorruptedThinkingBlocks, resolveSessionTranscriptPath } from '../src/lib/agents/claude/runtime/session-transcript-repair.mjs';

const original =
  JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '', signature: 'stale' },
        { type: 'text', text: 'preserve' },
      ],
    },
  }) + '\n';

async function transcript(t) {
  const homeDir = await mkdtemp(join(tmpdir(), 'repair-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const options = { tempDir: '/work', sessionId: 'example', homeDir };
  const file = resolveSessionTranscriptPath(options.tempDir, options.sessionId, homeDir);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, original);
  return { file, backup: file + '.pre-repair-backup', options };
}

for (const kind of ['directory', 'dangling link', 'empty file']) {
  test(kind + ' cannot serve as the Claude transcript backup', async t => {
    const { file, backup, options } = await transcript(t);
    if (kind === 'directory') await mkdir(backup);
    else if (kind === 'dangling link') await symlink(file + '.unexpected', backup);
    else await writeFile(backup, '');
    const result = await repairCorruptedThinkingBlocks(options);
    assert.equal(result.repaired, false);
    assert.match(result.reason, /backup/i);
    assert.equal(await readFile(file, 'utf8'), original);
    assert.equal((await readdir(dirname(file))).length, 2);
  });
}
test('a transcript link cannot replace the session during repair', async t => {
  const { file, options } = await transcript(t);
  await rm(file);
  await symlink('unavailable', file);
  const result = await repairCorruptedThinkingBlocks(options);
  assert.equal(result.repaired, false);
  assert.match(result.reason, /regular file/);
});

test('a subsequent Claude repair keeps the first backup and the current transcript content', async t => {
  const { file, backup, options } = await transcript(t);
  assert.equal((await repairCorruptedThinkingBlocks(options)).repaired, true);
  await writeFile(file, original.replace('preserve', 'new content').trimEnd());
  assert.equal((await repairCorruptedThinkingBlocks(options)).repaired, true);
  const repaired = await readFile(file, 'utf8');
  assert.match(repaired, /new content/);
  assert.doesNotMatch(repaired, /stale|\n$/);
  assert.equal(await readFile(backup, 'utf8'), original);
  assert.equal((await readdir(dirname(file))).length, 2);
});

test('concurrent Claude history survives a repair and the staging file is removed', async t => {
  const { file, backup, options } = await transcript(t);
  const lstat = fs.lstat;
  let reads = 0;
  t.mock.method(fs, 'lstat', async (path, ...args) => {
    if (path === file && ++reads === 2) await fs.appendFile(file, 'later message\n');
    return lstat(path, ...args);
  });
  const result = await repairCorruptedThinkingBlocks(options);
  assert.equal(result.repaired, false);
  assert.match(result.reason, /changed during repair/);
  assert.equal(await readFile(file, 'utf8'), original + 'later message\n');
  assert.equal(await readFile(backup, 'utf8'), original);
  assert.equal((await readdir(dirname(file))).length, 2);
});

test('failure to read the final byte must not silently remove a newline', async t => {
  const { file, options } = await transcript(t);
  const open = fs.open;
  t.mock.method(fs, 'open', async (path, flags, ...args) => {
    if (path === file && flags === 'r') throw Object.assign(new Error('read failure'), { code: 'EIO' });
    return open(path, flags, ...args);
  });
  const result = await repairCorruptedThinkingBlocks(options);
  assert.equal(result.repaired, false);
  assert.match(result.reason, /read failure/);
  assert.equal(await readFile(file, 'utf8'), original);
});
