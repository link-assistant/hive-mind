// Count require-exec-timeout findings per file with an empty baseline and
// compare them with eslint-rules/baselines/require-exec-timeout.json.
import { ESLint } from 'eslint';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(new URL('../..', import.meta.url).pathname);
const baseline = JSON.parse(fs.readFileSync(path.join(root, 'eslint-rules/baselines/require-exec-timeout.json'), 'utf8'));
const eslint = new ESLint({ cwd: root, overrideConfig: { rules: { 'hive/require-exec-timeout': ['error', { baseline: {} }] } } });
const results = await eslint.lintFiles(process.argv.slice(2).length ? process.argv.slice(2) : ['src', 'scripts']);
for (const result of results) {
  const file = path.relative(root, result.filePath);
  const count = result.messages.filter(m => m.ruleId === 'hive/require-exec-timeout').length;
  const allowed = baseline[file]?.count ?? 0;
  if (count !== allowed) console.log(`${file}\tfindings=${count}\tbaseline=${allowed}`);
}
