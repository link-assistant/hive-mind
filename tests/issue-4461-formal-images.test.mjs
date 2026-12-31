/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ensureFormalAiSidecarImage, FORMAL_AI_IMAGE_REPOSITORY } from '../src/lib/formal-ai/image.mjs';
import { removeFormalAiImage, listFormalAiImages } from '../src/lib/formal-ai/image-store.mjs';
import { runFormalAiMaintenanceTick } from '../src/lib/formal-ai/maintenance.mjs';
import { rollbackFormalAiMemory, runFormalAiMemoryCommand } from '../src/lib/formal-ai/updater.mjs';
import { FORMAL_AI_MEMORY_PATH } from '../src/lib/formal-ai/sidecar.mjs';
const image = FORMAL_AI_IMAGE_REPOSITORY + ':latest';
const denied = () => {
  throw Object.assign(new Error('permission denied'), { code: 1, stderr: 'permission denied' });
};
test('inspection denial cannot authorize a replacement pull or an empty cleanup inventory', async () => {
  const calls = [];
  const run = async (_, args) => {
    calls.push(args[0]);
    return denied();
  };
  await assert.rejects(ensureFormalAiSidecarImage({ env: { HIVE_MIND_FORMAL_AI_IMAGE: image }, run }));
  assert.ok(!calls.includes('pull'));
  await assert.rejects(listFormalAiImages({ run }));
});
test('changed tags, malformed inspections and missing removal proof cannot confirm deletion', async () => {
  for (const state of ['changed', 'partial', 'denied', 'retained']) {
    let removals = 0;
    const run = async (_, args) => {
      if (args[0] === 'rmi') {
        removals++;
        return { stdout: '' };
      }
      if (state === 'denied' && removals) return denied();
      if (state === 'partial') return { stdout: 'sha256:one|[' };
      return { stdout: 'sha256:' + (state === 'changed' ? 'two' : 'one') + '|' + JSON.stringify([image]) + '|[]|50' };
    };
    const result = await removeFormalAiImage({ repoTags: [image], id: 'sha256:one' }, { run });
    assert.equal(result.removed, false, state);
    assert.equal(removals, ['changed', 'partial'].includes(state) ? 0 : 1, state);
  }
});
test('rollback checks destination and backup hash before attempting a restore', async () => {
  const receipt = { from_schema_version: 1, memory_path: FORMAL_AI_MEMORY_PATH, backup_path: FORMAL_AI_MEMORY_PATH + '.schema-1.bak', original_sha256: 'a'.repeat(64), rollback_supported: true, rollback_strategy: 'restore_backup_path' };
  for (const override of [{ backup_path: 'other' }, { memory_path: '/other' }, {}, { original_sha256: null }]) {
    const calls = [];
    const result = await rollbackFormalAiMemory({
      image,
      receipt: { ...receipt, ...override },
      run: async (_, args) => {
        calls.push(args);
        return { stdout: 'b'.repeat(64) + '  ' + args.at(-1) };
      },
    });
    assert.equal(result.restored, false);
    assert.ok(calls.every(args => args.includes('sha256sum')));
  }
});
test('an embedded refusal survives a zero exit', async () => {
  await assert.rejects(runFormalAiMemoryCommand(image, ['migrate'], { run: async () => ({ stdout: JSON.stringify({ error: { code: 'writer_locked', message: 'busy' } }) }) }), /writer_locked/);
});
test('maintenance reports returned stage failures alongside thrown errors', async () => {
  const result = await runFormalAiMaintenanceTick({ stopIdle: denied, unloadIdle: async () => ({ status: 'unloaded', failed: ['id'] }), updateFormalAi: async () => ({ status: 'failed', stage: 'pull', error: 'denied' }), updateClis: async () => ({ status: 'skipped' }) });
  assert.deepEqual(
    result.errors.map(e => e.stage),
    ['stop-idle', 'unload-idle', 'formal-ai-update']
  );
});

test('restore stages a checked copy and preserves the live file if the backup changes', async t => {
  const { mkdtemp, rm, readFile, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { promisify } = await import('node:util');
  const { execFile } = await import('node:child_process');
  const root = await mkdtemp(join(tmpdir(), 'formal restore '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backup = join(root, 'backup');
  const live = join(root, 'live');
  const hash = text => createHash('sha256').update(text).digest('hex');
  const receipt = { from_schema_version: 1, memory_path: FORMAL_AI_MEMORY_PATH, backup_path: FORMAL_AI_MEMORY_PATH + '.schema-1.bak', original_sha256: hash('previous'), rollback_supported: true, rollback_strategy: 'restore_backup_path' };
  for (const changed of [true, false]) {
    await writeFile(live, 'live');
    await writeFile(backup, 'previous');
    const run = async (_, args) => {
      if (args.includes('sha256sum')) return { stdout: hash(await readFile(args.at(-1) === receipt.backup_path ? backup : live)) };
      assert.deepEqual(args.slice(-3), [receipt.backup_path, receipt.memory_path, receipt.original_sha256]);
      if (changed) await writeFile(backup, 'changed');
      return promisify(execFile)('sh', ['-c', args[args.indexOf('-c') + 1], 'sh', backup, live, receipt.original_sha256]);
    };
    const result = await rollbackFormalAiMemory({ image, receipt, run });
    assert.equal(result.verified, !changed, result.error);
    assert.equal(await readFile(live, 'utf8'), changed ? 'live' : 'previous');
  }
});
