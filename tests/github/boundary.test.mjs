// @hive-mind-test-suite default
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('the standalone manager embeds the GitHub adapter verbatim for curl and SSH', () => {
  const name = 'src/lib/github/manager/commands.sh';
  const fragment = readFileSync(join(root, name), 'utf8');
  const cli = readFileSync(join(root, 'src/hive-manager/cli.sh'), 'utf8');
  assert.ok(cli.includes(`# BEGIN ${name}\n${fragment}# END ${name}`));
});

test('direct GitHub commands and endpoints stay in the GitHub adapter', () => {
  const unexpected = [];
  function inspect(directory) {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (file === join('src', 'lib', 'github')) continue;
      if (entry.isDirectory()) {
        inspect(file);
        continue;
      }
      if (!/\.[cm]?js$/u.test(file)) continue;
      const lines = readFileSync(join(root, file), 'utf8').split('\n');
      for (const [i, line] of lines.entries()) {
        if (/^\s*(?:\/\/|\*)/u.test(line)) continue;
        if (/(?:\b(?:execFile(?:Sync|Async)?|spawn(?:Sync)?|runCommand|run)\(\s*['"]gh['"]|(?:[)$]|=\s*|return\s+)\x60gh (?:api|pr|issue|search|repo|auth|run) |https:\/\/api\.github\.com\/|\x60repos\/\$\{)/u.test(line)) unexpected.push(`${file}:${i + 1}`);
      }
    }
  }
  inspect('src');
  inspect('scripts');
  assert.deepEqual(unexpected, []);
});
