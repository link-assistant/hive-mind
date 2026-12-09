// Proves the overflow check in render-sales-script-diagrams.mjs rejects a translation that leaves its box.
// Run from the repository root: node experiments/sales-script-fit-negative.mjs
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'sales-fit-'));
try {
  cpSync('scripts', path.join(dir, 'scripts'), { recursive: true, filter: s => !s.includes('node_modules') });
  const lib = path.join(dir, 'scripts/sales-script-diagram.lib.mjs');
  writeFileSync(lib, readFileSync(lib, 'utf8').replace("github: ['Are you on GitHub?']", "github: ['Are you already using GitHub for your daily work?']"));
  try {
    execFileSync('node', ['scripts/render-sales-script-diagrams.mjs'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    console.log('UNEXPECTED: overflow was not detected');
    process.exit(1);
  } catch (error) {
    console.log('Detected as expected:\n' + error.stderr);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
