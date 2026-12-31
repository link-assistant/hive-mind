/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deployPlaywrightSkill, PLAYWRIGHT_SKILL_PRIMARY_DIR } from '../src/lib/playwright/skill.mjs';
import { deployHandoffSkill, HANDOFF_PRIMARY_SKILL_DIR } from '../src/lib/prompts/handoff-skill.mjs';
import { captureSessionOutcome, getRecordedSessions, resetSessionProgress } from '../src/lib/sessions/progress.mjs';
import { buildNoChangesNotice } from '../src/lib/sessions/working-session-summary.mjs';
import { chunkOrganizationIssues } from '../src/lib/prompts/organize.mjs';

for (const [deploy, primary] of [
  [deployPlaywrightSkill, PLAYWRIGHT_SKILL_PRIMARY_DIR],
  [deployHandoffSkill, HANDOFF_PRIMARY_SKILL_DIR],
]) {
  test(primary + ' preserves existing skill on an interrupted tracking check', async t => {
    const tempDir = await fs.mkdtemp(join(tmpdir(), 'skill4461-'));
    t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
    const sourceDir = join(tempDir, 'source');
    const target = join(tempDir, primary, 'SKILL.md');
    await fs.mkdir(join(tempDir, primary), { recursive: true });
    await fs.mkdir(sourceDir);
    await fs.writeFile(join(sourceDir, 'SKILL.md'), 'incoming');
    await fs.writeFile(target, 'local');
    const argv = { useHandoff: true, playwrightSkill: true };
    const result = await deploy({ tempDir, argv, sourceDir, $: () => async () => ({ code: 1, signal: 'SIGTERM' }) });
    assert.equal(await fs.readFile(target, 'utf8'), 'local');
    assert.equal(result.deployed, false);
    await deploy({ tempDir, argv, sourceDir });
    assert.equal(await fs.readFile(target, 'utf8'), 'local');
  });
  test(primary + ' refuses symlinked workspace parents', async t => {
    const tempDir = await fs.mkdtemp(join(tmpdir(), 'skill4461-'));
    t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
    const sourceDir = join(tempDir, 'source');
    await fs.mkdir(sourceDir);
    await fs.writeFile(join(sourceDir, 'SKILL.md'), 'incoming');
    await fs.symlink('source', join(tempDir, '.claude'));
    const result = await deploy({ tempDir, argv: { useHandoff: true, playwrightSkill: true }, sourceDir });
    assert.deepEqual(await fs.readdir(sourceDir), ['SKILL.md']);
    assert.equal(result.deployed, false);
  });
}
test('failed status or HEAD probes cannot create a repeated outcome', async () => {
  resetSessionProgress();
  for (const failed of [0, 1]) {
    let count = 0;
    const $ = () => async () => (count++ === failed ? { code: 0, signal: 'SIGTERM', stdout: 'deadbeef' } : { code: 0, stdout: 'deadbeef' });
    assert.equal(await captureSessionOutcome({ tempDir: '.', $, toolResult: { resultSummary: 'same' } }), null);
  }
  assert.equal(getRecordedSessions().length, 0);
  assert.equal(buildNoChangesNotice({ measured: false, hasChanges: false }), '');
});
test('organization rejects invalid bounds before producing prompts', () => {
  assert.throws(() => chunkOrganizationIssues({ issues: [], maxIssues: 0 }), TypeError);
  assert.throws(() => chunkOrganizationIssues({ issues: [], maxCharacters: 0 }), TypeError);
});
