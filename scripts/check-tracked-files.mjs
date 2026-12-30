/** Check the merge result's tracked sources, independent of local build output. */
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { TextDecoder } from 'node:util';

const [mode, warning, limit] = process.argv.slice(2);
const positiveInteger = value => /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value));
if (mode !== 'syntax' && !(mode === 'lines' && positiveInteger(warning) && positiveInteger(limit) && Number(limit) > Number(warning))) throw new Error('Expected syntax or lines <warning> <limit>');

// Read the complete inventory before checking anything. A failed or partial
// listing must fail the gate even if some filenames were already emitted.
const patterns = ['*.js', '*.mjs', '*.cjs'];
if (mode === 'lines') patterns.push('.github/workflows/*.yml', '.github/workflows/*.yaml', '.github/actions/*.yml', '.github/actions/*.yaml');
const inventory = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(execFileSync('git', ['ls-files', '-z', '--', ...patterns], { maxBuffer: 16 * 1024 * 1024 }));
if (inventory && (!inventory.endsWith('\0') || inventory.startsWith('\0') || inventory.includes('\0\0'))) throw new Error('Incomplete git ls-files inventory');
const files = inventory.split('\0').filter(file => file && ((mode === 'lines' && file.endsWith('.mjs')) || !/^(?:dev\/log|docs\/case-studies)\//u.test(file)));
if (!files.some(file => file.endsWith('js'))) throw new Error('No tracked JavaScript files found');
if (mode === 'lines' && !files.includes('.github/workflows/release.yml')) throw new Error('.github/workflows/release.yml not found');

for (const file of files) {
  if (!lstatSync(file).isFile()) throw new Error(`Expected a regular file: ${file}`);
  if (mode === 'syntax') {
    execFileSync(process.execPath, ['--check', '--', file], { stdio: 'inherit', timeout: 10000 });
    continue;
  }

  const source = readFileSync(file, 'utf8');
  const lines = source.split('\n').length - Number(source.endsWith('\n') || !source);
  if (lines <= Number(warning)) continue;
  const level = lines > Number(limit) ? 'error' : 'warning';
  const path = file.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A').replaceAll(',', '%2C').replaceAll(':', '%3A');
  console.log(`::${level} file=${path}::File has ${lines} lines (limit: ${limit}). Consider extracting code to stay within ${warning} lines.`);
  if (level === 'error') process.exitCode = 1;
}
console.log(`Checked ${files.length} tracked files (${mode}).`);
