// Some experiments replay a historical module with today's dependencies.
// Read the blob at its original path, then resolve its imports in this checkout.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const root = new URL('../../', import.meta.url);
const table = readFileSync(new URL('dev/log/issues/1422/pulls/4429/moves.tsv', root), 'utf8');
export const moves = new Map(
  table
    .trim()
    .split('\n')
    .slice(1)
    .map(row => row.split('\t'))
);

export function historicalModule(ref, original) {
  const hasOriginal = spawnSync('git', ['cat-file', '-e', `${ref}:${original}`], { cwd: root }).status === 0;
  const file = hasOriginal ? original : moves.get(original);
  const source = execFileSync('git', ['show', `${ref}:${file}`], { cwd: root, encoding: 'utf8' });
  return source.replace(/(\bfrom\s+|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]+\.mjs)\2/gu, (_, prefix, quote, specifier) => {
    const target = posix.join(posix.dirname(file), specifier);
    return prefix + quote + new URL(moves.get(target) ?? target, root).href + quote;
  });
}
