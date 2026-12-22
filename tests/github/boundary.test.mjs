// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

const managerAdapter = 'src/lib/github/manager/commands.sh';
const bundled = `# BEGIN ${managerAdapter}\n${readFileSync(join(root, managerAdapter), 'utf8')}# END ${managerAdapter}`;

test('the standalone manager embeds the GitHub adapter verbatim for curl and SSH', () => {
  const cli = readFileSync(join(root, 'src/hive-manager/cli.sh'), 'utf8');
  assert.ok(cli.includes(bundled));
});

test('direct GitHub commands and endpoints stay in the GitHub adapter', () => {
  const directCalls = [/\b(?:execFile(?:Sync|Async)?|spawn(?:Sync)?|runCommand|run|execFunc)\(\s*['"]gh(?:['"]| |-setup-git-identity\b)/u, /command:\s*['"]gh['"]/u, /(?:[)$]|=\s*|return\s+)\x60gh (?:api|pr|issue|search|repo|auth|run|release|workflow) /u, /https:\/\/api\.github\.com\/|\x60repos\/\$\{/u];
  const shellCalls = [/\bgh (?:api|pr|issue|search|repo|auth|run|release|workflow)\b/u];
  const unexpected = [];
  function inspect(directory) {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (file === join('src', 'lib', 'github') || file === join('src', 'lib', 'git-hosting')) continue;
      if (entry.isDirectory()) {
        inspect(file);
        continue;
      }
      if (!/\.(?:[cm]?js|sh)$/u.test(file)) continue;
      const source = readFileSync(join(root, file), 'utf8');
      const lines = (file === join('src', 'hive-manager', 'cli.sh') ? source.replace(bundled, bundled.replace(/[^\n]/gu, '')) : source).split('\n');
      const checks = file.endsWith('.sh') ? shellCalls : directCalls;
      for (const [i, line] of lines.entries()) {
        if (/^\s*(?:\/\/|\*|#)/u.test(line)) continue;
        if (checks.some(pattern => pattern.test(line))) unexpected.push(`${file}:${i + 1}`);
      }
    }
  }
  inspect('src');
  inspect('scripts');
  assert.deepEqual(unexpected, []);
});
