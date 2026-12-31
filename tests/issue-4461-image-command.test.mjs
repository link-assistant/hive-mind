/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { AGENTIC_CLI_TARGETS, readInstalledCliVersion } from '../src/lib/agents/cli/agentic-cli-updater.mjs';

for (const [id, name, entry, selector] of [
  ['codex', '@openai/codex', 'bin/codex.js', 'CODEX_AUTH_HOME'],
  ['gemini', '@google/gemini-cli', 'bundle/gemini.js', 'GEMINI_HISTORY_HOME'],
]) {
  test(`the image checks ${id} before even a version request`, { timeout: 10000 }, async t => {
    const home = await mkdtemp(path.join(tmpdir(), 'mounted-cli-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const bin = path.join(home, '.bun/bin');
    const pkg = path.join(home, 'old installation', 'node_modules', name);
    const wrapper = path.join(home, id);
    await mkdir(bin, { recursive: true });
    await mkdir(path.dirname(path.join(pkg, entry)), { recursive: true });
    await symlink(path.resolve('scripts/docker-hive-source.sh'), path.join(home, 'hive-source'));
    await symlink(path.resolve('src/cli/hive.mjs'), path.join(home, 'hive'));
    const dispatcher = await readFile('scripts/image-agentic-cli.sh', 'utf8');
    await writeFile(wrapper, dispatcher.replaceAll('/home/box/.bun/bin', bin), { mode: 0o700 });
    await writeFile(path.join(pkg, entry), '#!/bin/sh\necho ran >> "$HOME/probes"\necho "$1"\n', { mode: 0o700 });
    await symlink(path.join(pkg, entry), path.join(bin, id));
    const invoke = overrides => promisify(execFile)(wrapper, ['--version'], { env: { HOME: home, PATH: home + path.delimiter + process.env.PATH, ...overrides } });
    const manifest = installed => writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: installed, version: '1.0.0', bin: { [id]: entry } }));
    await manifest('@example/legacy');
    await assert.rejects(invoke(), /Reinstall upstream/u);
    await manifest(name);
    await assert.rejects(invoke({ [selector]: '' }), /migrate/u);
    if (id === 'gemini') {
      const legacy = path.join(pkg, '.hive-native-package.json');
      await writeFile(legacy, '{}');
      await assert.rejects(invoke(), /Reinstall upstream/u);
      await rm(legacy);
    }
    assert.equal((await invoke()).stdout.trim(), '--version');
    assert.equal(await readFile(path.join(home, 'probes'), 'utf8'), 'ran\n');
  });
  test(`the updater never runs an unrecognized ${id} installation`, async () => {
    const commands = [];
    const run = async command => {
      commands.push(command);
      return { stdout: '' };
    };
    await readInstalledCliVersion(
      AGENTIC_CLI_TARGETS.find(target => target.id === id),
      { env: { PATH: '', BUN_INSTALL: '/missing', HIVE_MIND_IMAGE_NATIVE_BIN: '/missing/bin' }, run }
    );
    assert.deepEqual(commands, ['bun']);
  });
}
