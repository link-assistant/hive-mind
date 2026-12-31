/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { measureDiskUsageBytes } from '../src/lib/resources/disk-usage.mjs';
import { getFreeDiskSpaceMB } from '../src/lib/resources/disk-guard.mjs';
import { collectReclaimableSpace, formatReclaimableSpaceLines } from '../src/lib/resources/reclaimable-space.mjs';
import { collectToolchainInventory, formatToolchainInventoryLines } from '../src/lib/agents/tools/runtime/chain-inventory.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'space estimate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
const denied = async () => {
  throw Object.assign(new Error('private path'), { code: 'EACCES' });
};

test('ambiguous free space cannot trigger automatic deletion', async () => {
  const row = '/dev/a 4000 1000 3000 25% /';
  for (const result of [{ stdout: 'header\n' + row, code: 1 }, { stdout: 'header\n' + row, stderr: 'failure' }, { stdout: 'header\n' + row.replace('3000', '3000xyz') }, { stdout: 'header\n' + row + '\n' + row }]) {
    assert.equal(await getFreeDiskSpaceMB('/tmp', { exec: async () => result }), null);
  }
});

test('incomplete du and fallback reads cannot report a verified empty tree', async t => {
  const root = await fixture(t);
  for (const result of [{ stdout: '' }, { stdout: '-1 path' }, { stdout: '8\tother' }, { stdout: '12\t' + root, signal: 'SIGTERM' }, { stdout: '10\t' + root, stderr: 'warning' }]) {
    const value = await measureDiskUsageBytes(root, { exec: async () => result, fileSystem: { ...fs, readdir: denied } });
    assert.deepEqual(value, { bytes: 0, truncated: true });
  }
  await fs.writeFile(join(root, 'a'), 'x');
  await fs.link(join(root, 'a'), join(root, 'b'));
  const once = await measureDiskUsageBytes(root, { exec: denied });
  await fs.unlink(join(root, 'b'));
  assert.deepEqual(once, await measureDiskUsageBytes(root, { exec: denied }));
  assert.equal((await measureDiskUsageBytes(root, { exec: denied, fileSystem: { ...fs, lstat: denied } })).truncated, true);
});

test('missing inventory and unknown snapshot ownership surface even without confirmed candidates', async t => {
  const home = await fixture(t);
  await fs.mkdir(join(home, 'snapshot', 'project'), { recursive: true });
  await fs.mkdir(join(home, 'storage', 'project'), { recursive: true });
  await fs.writeFile(join(home, 'storage', 'project', 'project.json'), '{');
  for (const fileSystem of [fs, { ...fs, readdir: denied }]) {
    const summary = await collectReclaimableSpace({ agentDataHome: home, tmpRoot: home, includeDocker: false, includeToolchains: false, fileSystem });
    assert.equal(summary.truncated, true);
    assert.ok(summary.errors.some(error => error.id === 'orphaned_agent_snapshots'));
    assert.match(formatReclaimableSpaceLines(summary).join(' '), /incomplete/i);
    assert.doesNotMatch(JSON.stringify(summary), /private path/);
  }
});

test('unverified version selection cannot recommend removing a default toolchain', async t => {
  const homeDir = await fixture(t);
  for (const name of ['v18.0.0', 'v20.0.0']) await fs.mkdir(join(homeDir, '.nvm', 'versions', 'node', name), { recursive: true });
  for (const fileSystem of [
    { ...fs, readFile: denied },
    { ...fs, readFile: async () => 'lts/*' },
  ]) {
    const inventory = await collectToolchainInventory({ homeDir, fileSystem, measure: false });
    assert.equal(inventory.supersededCount, 0);
    assert.equal(inventory.truncated, true);
    const lines = formatToolchainInventoryLines(inventory).join(' ');
    assert.match(lines, /incomplete/i);
    assert.doesNotMatch(lines, /uninstall|private path/);
  }
});

test('unknown SDK selections and unsafe version names do not suppress independently verified cleanup advice', async t => {
  const homeDir = await fixture(t);
  for (const name of ['.sdkman/candidates/java/17-tem', '.sdkman/candidates/java/21-tem', '.nvm/versions/node/v1;bad', '.nvm/versions/node/v2', '.pyenv/versions/3.11.1', '.pyenv/versions/3.12.1']) await fs.mkdir(join(homeDir, name), { recursive: true });
  const inventory = await collectToolchainInventory({ homeDir, measure: false, fileSystem: { ...fs, readlink: denied } });
  assert.equal(inventory.truncated, true);
  assert.deepEqual(
    inventory.entries.filter(item => item.command).map(item => item.kind),
    ['python']
  );
  assert.doesNotMatch(formatToolchainInventoryLines(inventory).join(' '), /v1;bad|private path|sdk uninstall/);
});
