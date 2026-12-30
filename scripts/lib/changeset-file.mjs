import { lstatSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

// Both the pull request and the release job consume one package per file.
// Match only the front matter. A Markdown example cannot authorize a bump.
export function readChangeset(file) {
  if (!lstatSync(dirname(file)).isDirectory() || !lstatSync(file).isFile()) throw new Error('Expected a regular changeset file');
  const lines = readFileSync(file, 'utf8').split(/\r?\n/u);
  if (lines[0]?.trimEnd() !== '---') throw new Error('Missing changeset header');
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---');
  if (end < 2) throw new Error('Missing changeset metadata or closing delimiter');
  const fields = lines
    .slice(1, end)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
  const match = fields.length === 1 && fields[0].match(/^(['"])@link-assistant\/hive-mind\1:\s+(major|minor|patch)(?:\s+#.*)?$/u);
  if (!match) throw new Error('Expected a single major, minor or patch bump for @link-assistant/hive-mind');
  const description = lines
    .slice(end + 1)
    .join('\n')
    .trim();
  if (!description) throw new Error('Changeset must include a non-empty description');
  return { type: match[2], description };
}
