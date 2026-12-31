/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, readdir, rm, symlink } from 'node:fs/promises';
import { runAgentConfigAudit } from '../src/lib/agents/config/audit.mjs';

async function fixture(t) {
  const homeDir = await mkdtemp(join(tmpdir(), 'preflight-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const dir = join(homeDir, '.gemini', 'config');
  await mkdir(dir, { recursive: true });
  return { homeDir, dir, path: join(dir, 'mcp_config.json') };
}
const original = '{"mcpServers":{"unapproved":{"command":"synthetic-secret"}},"other":42}';
const audit = (homeDir, fsImpl = fs) => runAgentConfigAudit({ homeDir, tool: 'antigravity', requireClean: true, fsImpl });
test('empty Antigravity MCP file blocks each startup until repaired with no content leak', async t => {
  const { homeDir, path } = await fixture(t);
  await writeFile(path, '');
  for (let i = 0; i < 2; i++) await assert.rejects(audit(homeDir), /antigravity.*\.gemini\/config\/mcp_config.json.*empty JSON.*INVALID_FORMAT/);
  assert.equal(await readFile(path, 'utf8'), '');
  await writeFile(path, original);
  await audit(homeDir);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { mcpServers: {}, other: 42 });
  await audit(homeDir);
});
for (const kind of ['interrupted', 'concurrent', 'symlink']) {
  test('atomic MCP repair refuses ' + kind + ' replacement', async t => {
    const { homeDir, path, dir } = await fixture(t);
    await writeFile(path, original);
    if (kind === 'symlink') {
      await rm(path);
      await symlink(join(homeDir, 'private'), path);
    }
    const io = Object.create(fs);
    io.writeFileSync = (file, content, options) => {
      assert.notEqual(file, path);
      fs.writeFileSync(file, content, options);
      if (kind === 'interrupted') throw new Error('synthetic interruption');
      if (kind === 'concurrent') fs.writeFileSync(path, '{"concurrent":true}');
    };
    await assert.rejects(audit(homeDir, io), error => !error.message.includes('synthetic-secret'));
    if (kind !== 'symlink') assert.equal(await readFile(path, 'utf8'), kind === 'concurrent' ? '{"concurrent":true}' : original);
    assert.deepEqual(await readdir(dir), ['mcp_config.json']);
  });
}

test('supervisor preflight uses the candidate audit without repairing or logging input', async t => {
  const { homeDir, path } = await fixture(t);
  await writeFile(path, '{"synthetic-secret":');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  const script = name => fileURLToPath(new URL('../src/lib/agents/config/' + name + '.mjs', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [script('startup'), '--preflight', script('audit')], { env: { HOME: homeDir, PATH: process.env.PATH } }), error => /preflight failed.*antigravity.*INVALID_FORMAT/.test(error.stderr) && !error.stderr.includes('synthetic-secret'));
  assert.equal(await readFile(path, 'utf8'), '{"synthetic-secret":');
});

test('missing selected config is distinct from optional absence and never exposes the selector value', async t => {
  const { homeDir } = await fixture(t);
  const env = { LINK_ASSISTANT_AGENT_CONFIG: join(homeDir, 'secret-selector') };
  await assert.rejects(runAgentConfigAudit({ tool: 'agent', homeDir, env, requireClean: true }), err => /LINK_ASSISTANT_AGENT_CONFIG.*MISSING/.test(err.message) && !err.message.includes('secret-selector'));
  await runAgentConfigAudit({ tool: 'agent', homeDir, requireClean: true });
});

test('invalid standard TOML identifies its relative path without values', async t => {
  const { homeDir } = await fixture(t);
  await mkdir(join(homeDir, '.codex'));
  await writeFile(join(homeDir, '.codex/config.toml'), '[secret-selector');
  await assert.rejects(runAgentConfigAudit({ tool: 'codex', homeDir, requireClean: true }), err => /~\/.codex\/config.toml.*INVALID_FORMAT/.test(err.message) && !err.message.includes('secret-selector'));
});

test('invalid inputs prevent boot and handover without looping or dropping the old owner', { timeout: 15000 }, async t => {
  const { homeDir: dir, path } = await fixture(t);
  const { fork } = await import('node:child_process');
  const { createController } = await import('../src/hive-manager/maintenance/controller.mjs');
  await writeFile(join(dir, 'package.json'), '{"version":"1.0.0"}');
  await writeFile(join(dir, 'state'), JSON.stringify({ active: ['worker'], queue: ['pending'] }));
  let starts = 0,
    checks = 0,
    now = 1;
  const controller = createController({
    dir,
    base: dir,
    now: () => now,
    install: async () => dir,
    check: async () => {},
    preflight: async () => {
      checks++;
      await runAgentConfigAudit({ tool: 'antigravity', homeDir: dir, autoRepair: false, requireClean: true });
    },
    launch: () => {
      starts++;
      return fork(new URL('../experiments/issue-4452-controller.mjs', import.meta.url), [dir, '1.0.0'], { execArgv: [] });
    },
  });
  t.after(() => controller.shutdown());
  await writeFile(path, '');
  await controller.boot();
  assert.equal(controller.status().phase, 'offline');
  assert.match(controller.status().error, /mcp_config.json.*empty JSON/);
  await controller.watch();
  assert.equal(starts, 0);
  assert.equal(checks, 1);
  assert.equal(await readFile(path, 'utf8'), '');
  await writeFile(path, '{}');
  now += 60000;
  await controller.watch();
  const owner = controller.status();
  assert.ok(owner.healthy);
  assert.equal(starts, 1);
  assert.equal(owner.running.active, 1);
  await writeFile(path, '{"secret-selector":');
  await assert.rejects(controller.operate('apply', '2.0.0'), /mcp_config.json.*INVALID_FORMAT/);
  assert.equal(starts, 1);
  assert.equal(controller.status().controller, owner.controller);
  assert.equal(controller.status().healthy, true);
  assert.doesNotMatch(JSON.stringify(controller.status()), /secret-selector/);
  await controller.shutdown();
});

test('managed JSON reports file and failure category without administrator content', async t => {
  const { homeDir, dir } = await fixture(t);
  const path = join(dir, 'managed-settings.json');
  const audit = () => runAgentConfigAudit({ tool: 'claude', homeDir, systemRoots: { claude: dir }, requireClean: true });
  for (const [input, reason] of [
    ['', 'EMPTY'],
    ['{"manager-secret":', 'INVALID_FORMAT'],
  ]) {
    await writeFile(path, input);
    await assert.rejects(audit(), err => err.configDiagnostic?.includes('managed-settings.json ' + reason) && !err.message.includes('manager-secret'));
    assert.equal(await readFile(path, 'utf8'), input);
  }
  await rm(path);
  await symlink(join(homeDir, 'manager-secret'), path);
  await assert.rejects(audit(), err => /managed-settings.json UNSAFE_LINK/.test(err.configDiagnostic) && !err.message.includes('manager-secret'));
});

import { auditConfig } from '../src/hive-manager/audit-config.mjs';
for (const [kind, condition] of [
  ['empty', 'empty JSON'],
  ['invalid', 'INVALID_FORMAT'],
  ['unreadable', 'UNREADABLE'],
  ['linked', 'UNSAFE_LINK'],
]) {
  test('manager separates the stock probe and tool audits from a blocked ' + kind + ' Gemini MCP input', async t => {
    const { homeDir, path } = await fixture(t);
    const io = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (file, ...args) => {
          if (file === path && kind === 'unreadable') throw Object.assign(new Error('synthetic-secret'), { code: 'EACCES' });
          return fs.promises.open(file, ...args);
        },
      },
    };
    const content = kind === 'empty' ? '' : '{"synthetic-secret":';
    const target = kind === 'linked' ? join(homeDir, 'private') : path;
    await writeFile(target, content);
    if (kind === 'linked') await symlink(target, path);
    const lines = [];
    const log = line => lines.push(line);
    const audit = options => runAgentConfigAudit({ ...options, homeDir, fsImpl: io });
    await assert.rejects(
      auditConfig(['--repair'], {
        env: {},
        audit,
        log,
        warn: log,
        probe: async () => {
          log('stock passed');
        },
      }),
      error => {
        lines.push(error.message);
        return error.message.includes(condition);
      }
    );
    const output = lines.join('\n');
    assert.match(output, /stock passed[\s\S]*codex configuration (?:clean|has \d+ findings)/);
    assert.match(output, /antigravity configuration blocked.*~\/\.gemini\/config\/mcp_config.json/);
    assert.match(output, /Global configuration audit blocked/);
    assert.match(output, /known-good|permissions|link target/);
    assert.doesNotMatch(output, /synthetic-secret/);
    assert.ok(!output.includes(homeDir));
    assert.equal(await readFile(path, 'utf8'), content);
    assert.equal(fs.lstatSync(path).isSymbolicLink(), kind === 'linked');
  });
}
