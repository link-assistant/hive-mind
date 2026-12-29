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
