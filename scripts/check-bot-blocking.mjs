/** Independent of ESLint ignores, per-file overrides and inline configuration. */
import { readFileSync } from 'node:fs';
import { Linter } from 'eslint';
import rule from '../eslint-rules/no-sync-in-bot-process.mjs';
import { botProcessFiles } from '../eslint-rules/bot-import-closure.mjs';

const files = botProcessFiles(process.cwd());
const linter = new Linter();
const config = { files: ['**/*.{js,mjs,cjs}'], plugins: { hive: { rules: { 'no-sync-in-bot-process': rule } } }, rules: { 'hive/no-sync-in-bot-process': 'error' } };
let checked = 0;
for (const filename of files) {
  const messages = linter.verify(readFileSync(filename, 'utf8'), config, { filename, allowInlineConfig: false });
  for (const message of messages) {
    console.error(filename + ':' + message.line + ':' + message.column + ' ' + message.message);
    process.exitCode = 1;
  }
  checked++;
}
if (!checked || checked !== files.length) throw new Error('Incomplete bot lint coverage');
console.log('Checked ' + checked + ' reachable bot modules');
