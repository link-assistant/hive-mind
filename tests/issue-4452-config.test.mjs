/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile, readdir, writeFile, symlink, unlink } from 'node:fs/promises';
import { renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditGitConfig } from '../src/hive-manager/maintenance/git-config.mjs';
import { assertGhAuthenticatedInToolEnv } from '../src/lib/github/auth/tool-env-gh-auth.mjs';

test('Git config restore is scoped to a verified damaged source, matching plan and preserved original', async t => {
  const home = await mkdtemp(join(tmpdir(), 'git-config-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, '.gitconfig');
  const messages = [];
  const audit = (...args) => auditGitConfig(['legacy', ...args], { env: { PATH: process.env.PATH, HOME: home }, authenticate: async () => {}, log: text => messages.push(text) });
  assert.equal(await audit(), 1);
  assert.match(messages.at(-1), /missing/);
  await symlink('absent', path);
  assert.equal(await audit(), 1);
  assert.match(messages.at(-1), /unsafe/);
  await unlink(path);
  const broken = '[broken-secret\n';
  const good = '[user]\n name = private-user\n';
  await writeFile(path, broken);
  await writeFile(path + '.known-good', good);
  assert.equal(await audit(), 1);
  const approval = messages.at(-1).split(' ').at(-1);
  assert.match(approval, /^[a-f0-9]{64}$/);
  await writeFile(path + '.known-good', good + '\n');
  assert.equal(await audit('--restore', approval), 1);
  assert.equal(await readFile(path, 'utf8'), broken);
  await writeFile(path + '.known-good', good);
  await writeFile(path + '.lock', 'other');
  assert.equal(await audit('--restore', approval), 1);
  assert.equal(await readFile(path + '.lock', 'utf8'), 'other');
  await unlink(path + '.lock');
  assert.equal(await audit('--restore', approval), 0);
  const backup = (await readdir(home)).find(name => name.includes('.damaged-'));
  assert.equal(await readFile(join(home, backup), 'utf8'), broken);
  assert.equal(await readFile(path, 'utf8'), good);
  assert.equal(await audit('--restore', approval), 1);
  assert.equal(await audit(), 0);
  assert.doesNotMatch(messages.join('\n'), /broken-secret|private-user/);
});

test('a transient GitHub check does not prescribe reauthentication', async () => {
  const check = stderr =>
    assertGhAuthenticatedInToolEnv({
      toolEnv: {},
      run: async () => {
        throw Object.assign(new Error('Probe failed'), { stderr });
      },
    });
  await assert.rejects(check('TLS handshake timeout'), err => err.code === 'GH_AUTH_UNVERIFIED' && /TLS handshake timeout/.test(err.message) && !/login|not authenticated/.test(err.message));
  await assert.rejects(check('HTTP 401 Bad credentials'), { code: 'GH_AUTH_REQUIRED' });
});

test('Git restore refuses to publish or delete a competing lock after preserving the original', async t => {
  const home = await mkdtemp(join(tmpdir(), 'git-competing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, '.gitconfig');
  await writeFile(path, '[broken\n');
  await writeFile(path + '.known-good', '[user]\n name = approved\n');
  const messages = [];
  const audit = (...args) =>
    auditGitConfig(['legacy', ...args], {
      env: { PATH: process.env.PATH, HOME: home },
      authenticate: async () => {},
      log: text => {
        messages.push(text);
        if (text.startsWith('Original preserved')) {
          renameSync(path + '.lock', path + '.old-lock');
          writeFileSync(path + '.lock', '[user]\n name = unapproved\n');
        }
      },
    });
  assert.equal(await audit(), 1);
  const plan = messages.at(-1).split(' ').at(-1);
  assert.equal(await audit('--restore', plan), 1);
  assert.equal(await readFile(path, 'utf8'), '[broken\n');
  assert.equal(await readFile(path + '.lock', 'utf8'), '[user]\n name = unapproved\n');
  assert.doesNotMatch(messages.join('\n'), /Restored|unapproved/);
});
