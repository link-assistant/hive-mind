/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, writeFile, rm, readFile, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyGemini } from '../src/hive-manager/empty-gemini.mjs';

test('empty Gemini recovery is reversible and cannot replace credentials, links or earlier backups', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'config-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini', 'config');
  const path = join(dir, 'mcp_config.json');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const run = (...args) => emptyGemini(args, home);
  await assert.rejects(run('inspect', 'config'), /mcp_config.json.*ENOENT/);
  await writeFile(path, '');
  const { backup } = await run('save', 'config');
  await writeFile(path, '{malformed-secret');
  await assert.rejects(run('save', 'config'), error => !error.message.includes('secret'));
  await assert.rejects(run('restore', 'config', backup), /EEXIST/);
  assert.equal(await readFile(path, 'utf8'), '{malformed-secret');
  await unlink(path);
  await symlink('/dev/null', path);
  await assert.rejects(run('save', 'config'), /regular file/);
  await unlink(path);
  await run('restore', 'config', backup);
  assert.equal(await readFile(path, 'utf8'), '');
});
