// List require-exec-timeout findings (line and enclosing top-level declaration) with an empty baseline.
import { ESLint } from 'eslint';
import fs from 'node:fs';
const eslint = new ESLint({ overrideConfig: { rules: { 'hive/require-exec-timeout': ['error', { baseline: {} }] } } });
for (const result of await eslint.lintFiles(process.argv.slice(2))) {
  const lines = fs.readFileSync(result.filePath, 'utf8').split('\n');
  for (const m of result.messages.filter(m => m.ruleId === 'hive/require-exec-timeout')) {
    let owner = '';
    for (let i = m.line - 1; i >= 0; i--) {
      const match = lines[i].match(/^(?:export )?(?:const|async function|function) ([A-Za-z0-9_$]+)/);
      if (match) {
        owner = match[1];
        break;
      }
    }
    console.log(`${result.filePath.split('/src/')[1]}:${m.line}\t${owner}\t${lines[m.line - 1].includes('QUIET_PROBE') ? 'QUIET_PROBE' : ''}`);
  }
}
