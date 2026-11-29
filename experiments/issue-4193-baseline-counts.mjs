// Prints every eslint baseline entry whose count no longer matches the code
// (tests/lint-enforcement-3278.test.mjs stops at the first mismatch).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
for (const name of ['no-sync-in-bot-process', 'require-exec-timeout']) {
  const baseline = JSON.parse(fs.readFileSync(path.join(rootDir, 'eslint-rules', 'baselines', `${name}.json`), 'utf8'));
  const eslint = new ESLint({ cwd: rootDir, overrideConfig: { rules: { [`hive/${name}`]: ['error', { baseline: {} }] } } });
  const results = await eslint.lintFiles(Object.keys(baseline).map(file => path.join(rootDir, file)));
  for (const result of results) {
    const file = path.relative(rootDir, result.filePath).split(path.sep).join('/');
    const count = result.messages.filter(message => message.ruleId === `hive/${name}`).length;
    if (count !== baseline[file].count) console.log(`${name}\t${file}\t${baseline[file].count} -> ${count}`);
  }
}
