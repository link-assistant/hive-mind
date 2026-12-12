// Proves the overflow check in render-sales-script-diagrams.mjs rejects a translation that leaves its box.
// Run from the repository root: node experiments/sales-script-fit-negative.mjs
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'sales-fit-'));
try {
  const renderer = 'scripts/render-sales-script-diagrams.mjs';
  const library = 'scripts/sales-script-diagram.lib.mjs';
  const label = 'Are you already using GitHub for your daily work?';
  const source = readFileSync(library, 'utf8');
  const modified = source.replace("github: ['Are you on GitHub?']", `github: ['${label}']`);
  if (modified === source) throw new Error('Could not replace the English GitHub label');

  mkdirSync(path.join(dir, 'scripts'));
  copyFileSync(renderer, path.join(dir, renderer));
  writeFileSync(path.join(dir, library), modified);
  try {
    execFileSync(process.execPath, [renderer], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    throw new Error('The renderer accepted the overflowing label');
  } catch (error) {
    if (error.status !== 1 || !error.stderr?.includes(`"${label}" wider than its box`)) throw error;
    console.log('Detected as expected:\n' + error.stderr);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
