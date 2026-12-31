/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { copyDockerProjectedFile, planToolProviderProjection, readConfiguredProviderModel, ToolProviderProjectionError } from '../src/lib/agents/tools/runtime/provider-projection.mjs';
import { buildOpenCodePrivateConfig } from '../src/lib/agents/opencode/task-config.mjs';

function sanitized(error) {
  assert.ok(error instanceof ToolProviderProjectionError);
  assert.doesNotMatch(error.message, /private-canary/);
  return true;
}

const home = async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'private-canary-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
};

test('routed Codex distinguishes an absent limit from a denied or incomplete read', async t => {
  const options = { tool: 'codex', useRouter: true, env: {}, homeDir: await home(t) };
  assert.deepEqual((await planToolProviderProjection(options)).env, {});
  for (const code of ['EACCES', 'EIO', 'ELOOP']) {
    const fsImpl = {
      open: async () => {
        throw Object.assign(new Error('private-canary'), { code });
      },
    };
    await assert.rejects(planToolProviderProjection({ ...options, fsImpl }), sanitized);
  }
});

test('partial reads, close failures and changed files cannot restore a default', async () => {
  for (const fault of ['short', 'changed', 'close', 'oversize', 'decode']) {
    let closed = 0,
      stats = 0;
    const fsImpl = {
      open: async () => ({
        stat: async () => ({ size: fault === 'oversize' ? 1048577 : 1, mtimeMs: fault === 'changed' ? stats++ : 1, isFile: () => true }),
        read: async (buf, offset) => {
          buf[0] = fault === 'decode' ? 255 : 32;
          return { bytesRead: offset || fault === 'short' ? 0 : 1 };
        },
        close: async () => {
          closed++;
          if (fault === 'close') throw new Error('private-canary');
        },
      }),
    };
    await assert.rejects(planToolProviderProjection({ tool: 'codex', env: {}, fsImpl, useRouter: true }), sanitized, fault);
    assert.equal(closed, 1);
  }
});

test('selected XDG config must exist and parse before either model choice or projection', async t => {
  const homeDir = await home(t);
  const filename = path.join(homeDir, 'selected');
  for (const tool of ['opencode', 'agent']) {
    const env = tool === 'agent' ? { LINK_ASSISTANT_AGENT_CONFIG: filename } : { OPENCODE_CONFIG: filename };
    for (const source of [null, '', 'null', '[]', '{"bad":"private-canary"', '{"model":1/*oops*/2}', '{}/*']) {
      if (source === null) await fs.rm(filename, { force: true });
      else await fs.writeFile(filename, source);
      await assert.rejects(planToolProviderProjection({ tool, env, homeDir }), sanitized);
      await assert.rejects(readConfiguredProviderModel(tool, { env, homeDir }), sanitized);
    }
    await fs.writeFile(filename, '{/*test*/"model":"vendor/name",}');
    assert.equal(await readConfiguredProviderModel(tool, { env, homeDir }), 'vendor/name');
  }
});

test('nested settings are rejected before recursive stripping or credential projection', async t => {
  const homeDir = await home(t);
  const text = '{"model":' + '['.repeat(4000) + '0' + ']'.repeat(4000) + '}';
  for (const tool of ['qwen', 'gemini', 'claude']) {
    const dir = path.join(homeDir, '.' + tool);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'settings.json'), text);
    await assert.rejects(planToolProviderProjection({ tool, homeDir, env: {} }), sanitized);
  }
  await assert.rejects(planToolProviderProjection({ tool: 'opencode', homeDir, env: { OPENCODE_CONFIG_CONTENT: text } }), sanitized);
});

test('OpenCode private settings preserve JSONC but never overwrite malformed inline values', () => {
  assert.equal(JSON.parse(buildOpenCodePrivateConfig('{/*keep*/"model":"one",}')).model, 'one');
  for (const input of ['[1]', '{"private-canary":', '{}/*']) assert.throws(() => buildOpenCodePrivateConfig(input), /Invalid configuration/);
});

test('Docker installation requires a matching readback even on exit zero', async t => {
  const dir = await home(t);
  const file = { target: path.join(dir, 'config file'), content: 'private-canary-設定\n' };
  const command = path.join(dir, 'docker');
  const env = { PATH: dir + path.delimiter + process.env.PATH };
  for (const script of ['cat >/dev/null', 'cat >/dev/null; printf "%064d  -\\n" 0']) {
    await fs.writeFile(command, '#!/bin/sh\n' + script + '\n', { mode: 0o700 });
    await assert.rejects(copyDockerProjectedFile('task', file, env), sanitized);
  }
  await fs.writeFile(command, '#!/bin/sh\nshift 3\nexec "$@"\n');
  await copyDockerProjectedFile('task', file, env);
  assert.equal(await fs.readFile(file.target, 'utf8'), file.content);
});
