/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { verifyToolDataRuntimeVersions } from '../src/verify-agent-runtime.mjs';

const versionEnv = {
  HIVE_MIND_AGENT_CLI_VERSION: '1.2.3',
  HIVE_MIND_OPENCODE_VERSION: '2.3.4',
  HIVE_MIND_GEMINI_CLI_VERSION: '3.4.5',
  HIVE_MIND_QWEN_CODE_VERSION: '4.5.6',
};
const tools = [
  ['agent', versionEnv.HIVE_MIND_AGENT_CLI_VERSION],
  ['opencode', versionEnv.HIVE_MIND_OPENCODE_VERSION],
  ['gemini', versionEnv.HIVE_MIND_GEMINI_CLI_VERSION],
  ['qwen', versionEnv.HIVE_MIND_QWEN_CODE_VERSION],
];

for (const [label, opencodeVersion, overrides, mismatch] of [
  ['checks native versions in disposable state', versionEnv.HIVE_MIND_OPENCODE_VERSION, {}, false],
  ['accepts the OpenCode 2.x banner', 'opencode v2.3.4', {}, false],
  ['rejects a changed CLI', '2.3.3', {}, true],
  ['accepts the configured image version', '2.3.5', { HIVE_MIND_OPENCODE_VERSION: '2.3.5' }, false],
]) {
  test(`data-layout runtime verification ${label}`, { timeout: 8000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-data-versions-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const capture = path.join(root, 'children.jsonl');
    const commands = {};
    for (const [tool, version] of [...tools, ['rg', 'ripgrep 14.1.1']]) {
      const command = path.join(root, `${tool}.mjs`);
      await fs.writeFile(command, `#!${process.execPath}\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({args: process.argv.slice(2), home: process.env.HOME, data: process.env.XDG_DATA_HOME, inherited: Object.hasOwn(process.env, 'CODEX_API_KEY') || Object.hasOwn(process.env, 'NODE_OPTIONS')})+'\\n');\nconsole.log(${JSON.stringify(tool === 'opencode' ? opencodeVersion : version)});\n`, { mode: 0o700 });
      commands[`${tool}Command`] = command;
    }
    const check = verifyToolDataRuntimeVersions({ ...commands, homeDir: root, cwd: root, env: { ...versionEnv, ...overrides } });
    if (mismatch) await assert.rejects(check, /data-storage CLI version/iu);
    else await check;
    const children = (await fs.readFile(capture, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(children.length, mismatch ? 2 : 5);
    for (const child of children) {
      assert.deepEqual(child.args, ['--version']);
      assert.equal(child.home, root);
      assert.equal(child.data, path.join(root, '.local/share'));
      assert.equal(child.inherited, false);
    }
  });
}

for (const search of ['missing', 'broken', 'working']) {
  test(`masked Agent cache requires a ${search} PATH search runtime`, { timeout: 8000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-search-runtime-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const commands = {};
    for (const [name, version] of [...tools, ['rg', search === 'working' ? 'ripgrep 14.1.1' : '']]) {
      const command = path.join(root, name);
      if (name !== 'rg' || search !== 'missing') await fs.writeFile(command, `#!${process.execPath}\nconsole.log(${JSON.stringify(version)});\n`, { mode: 0o700 });
      commands[`${name}Command`] = command;
    }
    const check = verifyToolDataRuntimeVersions({ ...commands, homeDir: root, cwd: root, env: versionEnv });
    if (search === 'working') await check;
    else await assert.rejects(check);
  });
}

for (const changed of ['gemini', 'qwen']) {
  test(`runtime verification refuses an unattested ${changed} version`, { timeout: 8000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-oauth-versions-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const commands = {};
    for (const [name, version] of [...tools, ['rg', 'ripgrep 14.1.1']]) {
      const command = path.join(root, name);
      await fs.writeFile(command, `#!${process.execPath}\nconsole.log(${JSON.stringify(name === changed ? '999.0.0' : version)});\n`, { mode: 0o700 });
      commands[`${name}Command`] = command;
    }
    await assert.rejects(verifyToolDataRuntimeVersions({ ...commands, homeDir: root, cwd: root, env: versionEnv }), /data-storage CLI version/iu);
  });
}
