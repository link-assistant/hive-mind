/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('all three images and the source installer retain independent Bun package bytes', async () => {
  for (const filename of ['Dockerfile', 'Dockerfile.dind', 'coolify/Dockerfile', 'scripts/install-image-package.sh']) {
    const source = await fs.readFile(new URL(`../${filename}`, import.meta.url), 'utf8');
    const installs = [...source.matchAll(/\bbun install ([^\n]+)/gu)];
    assert.ok(installs.length > 0, filename);
    for (const [, args] of installs) assert.match(args, /(?:^|\s)--backend=copyfile(?:\s|$)/u, filename);
  }
});

const bun = spawnSync('bun', ['--version'], { encoding: 'utf8', timeout: 5000, maxBuffer: 16384 });
const optional = process.env.HIVE_MIND_REQUIRE_BUN !== '1';
test('real Bun keeps the image package and stock command independent across subsequent global installs', { timeout: 60000, skip: optional && (bun.status !== 0 || process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) }, async t => {
  assert.equal(bun.status, 0, 'The image packaging check requires Bun');
  const root = await fs.mkdtemp(join(tmpdir(), 'image install-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const prefix = join(root, 'bun');
  const env = { HOME: root, BUN_INSTALL: prefix, BUN_INSTALL_CACHE_DIR: join(root, 'cache'), PATH: join(prefix, 'bin') + ':' + process.env.PATH, npm_config_offline: 'true' };
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', timeout: 15000, maxBuffer: 262144 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.trim();
  };
  const source = join(root, 'source');
  const version = '0.0.0-synthetic';
  const bin = { hive: 'src/cli/hive.mjs', 'hive-manager': 'src/hive-manager/cli.sh' };
  for (const entry of Object.values(bin)) {
    await fs.mkdir(join(source, entry, '..'), { recursive: true });
    await fs.writeFile(join(source, entry), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  }
  const name = '@link-assistant/hive-mind';
  await fs.writeFile(join(source, 'package.json'), JSON.stringify({ name, version, bin }));
  for (const file of ['verify-agent-runtime.mjs', 'codex-stock-skills-0.164.0.json', 'codex-stock-skills-0.172.0.json']) await fs.writeFile(join(source, 'src', file), '{}\n');
  run('bash', [resolve('scripts/install-image-package.sh'), source]);

  // Only the Hive version stubs may run. A real agent would need credentials.
  const stock = join(root, 'stock');
  await fs.mkdir(stock);
  await fs.writeFile(join(stock, 'package.json'), JSON.stringify({ name: '@openai/codex', version, bin: { codex: 'codex.js' } }));
  const sentinel = '#!/bin/sh\ntouch "$HOME/unexpected"\nexit 99\n';
  await fs.writeFile(join(stock, 'codex.js'), sentinel, { mode: 0o755 });
  const archive = join(root, run('npm', ['pack', '--ignore-scripts', '--silent', stock]));
  const packages = join(prefix, 'install/global/node_modules');
  for (const layout of ['Dockerfile', 'Dockerfile.dind', 'coolify/Dockerfile']) {
    const recipe = await fs.readFile(layout, 'utf8');
    assert.ok(recipe.includes('bash /tmp/hive-mind-source/scripts/install-image-package.sh'));
    const args = recipe.match(/bun install ([\w= -]+) "@openai\/codex@/u)?.[1];
    assert.equal(args, '--backend=copyfile -g', layout);
    run('bun', ['install', ...args.split(' '), archive]);
    for (const file of [join(name, 'package.json'), join(name, bin.hive), '@openai/codex/package.json', '@openai/codex/codex.js']) {
      const info = await fs.lstat(join(packages, file));
      assert.ok(info.isFile() && info.nlink === 1, layout + ' ' + file);
    }
    assert.equal(await fs.readFile(join(prefix, 'bin/codex'), 'utf8'), sentinel);
    await assert.rejects(fs.stat(join(root, 'unexpected')), { code: 'ENOENT' });
    for (const command of Object.keys(bin)) assert.equal(run(command, ['--version']), version);
  }
});
