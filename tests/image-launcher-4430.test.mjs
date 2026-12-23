/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');
const launcher = JSON.parse(read('package.json')).bin.hive;
const tools = ['install-native-gemini.mjs', 'install-native-codex.mjs', 'verify-agent-runtime.mjs'];

for (const image of ['Dockerfile', 'Dockerfile.dind', 'coolify/Dockerfile']) {
  test(`${image} runs all three installed helpers from the resolved source directory`, () => {
    const source = read(image);
    const copy = source.indexOf('COPY --chmod=0755 scripts/docker-hive-source.sh /usr/local/bin/hive-source');
    for (const tool of tools) {
      const command = source.indexOf(`node "$(hive-source)/${tool}"`);
      assert.ok(copy >= 0 && command > copy, `${image} must resolve ${tool} from the installed package`);
    }
  });
}

for (const target of new Set([launcher, 'src/hive.mjs'])) {
  test(`image tools resolve through a global hive symlink to ${target}`, t => {
    const bin = mkdtempSync(join(tmpdir(), 'hive bin-'));
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    symlinkSync(join(root, target), join(bin, 'hive'));
    const source = execFileSync('bash', ['scripts/docker-hive-source.sh'], { cwd: root, env: { PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', timeout: 5000 }).trim();
    for (const tool of tools) assert.equal(realpathSync(join(source, tool)), realpathSync(join(root, 'src', tool)));
  });
}
