// Proves the renderer rejects a translation that leaves its box and preserves the published assets.
// Run from the repository root: node experiments/sales-script-fit-negative.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { SALES_SCRIPT_ASSET_DIR, salesScriptAssetName } from '../scripts/lib/sales-script-diagram.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'sales-fit-'));
try {
  const renderer = 'scripts/render-sales-script-diagrams.mjs';
  const library = 'scripts/lib/sales-script-diagram.mjs';
  const label = 'Are you already using GitHub for your daily work?';
  const source = readFileSync(library, 'utf8');
  const modified = source.replace("github: ['Are you on GitHub?']", `github: ['${label}']`);
  if (modified === source) throw new Error('Could not replace the English GitHub label');

  mkdirSync(path.join(dir, 'scripts'));
  copyFileSync(renderer, path.join(dir, renderer));
  writeFileSync(path.join(dir, library), modified);

  const assetDir = path.join(dir, SALES_SCRIPT_ASSET_DIR);
  const assetName = salesScriptAssetName('en', 'svg');
  const original = readFileSync(path.join(SALES_SCRIPT_ASSET_DIR, assetName));
  mkdirSync(assetDir, { recursive: true });
  writeFileSync(path.join(assetDir, assetName), original);

  try {
    execFileSync(process.execPath, [renderer], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    throw new Error('The renderer accepted the overflowing label');
  } catch (error) {
    if (error.status !== 1 || !error.stderr?.includes(`"${label}" wider than its box`)) throw error;
    console.log('Detected as expected:\n' + error.stderr);
  }

  assert.deepEqual(readdirSync(assetDir), [assetName]);
  assert.deepEqual(readFileSync(path.join(assetDir, assetName)), original);
  console.log('Existing assets are unchanged.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
