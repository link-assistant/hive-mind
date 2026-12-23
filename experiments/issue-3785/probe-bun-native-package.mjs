// Tiny real-Bun image-package installation; ELF-shaped fixtures are never run.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nativeCodexPackagingFixture } from '../../tests/helpers/native-codex-fixture.mjs';

const execute = promisify(execFile);
const repository = fileURLToPath(new URL('../../', import.meta.url));
const bun = process.argv[2] || 'bun';
const cleanup = [];
const run = (command, args, env, cwd) => execute(command, args, { env, cwd, maxBuffer: 262144, timeout: 20000, killSignal: 'SIGKILL' });
try {
  for (const layout of ['Dockerfile', 'Dockerfile.dind', 'coolify/Dockerfile']) {
    const fixture = await nativeCodexPackagingFixture({ after: operation => cleanup.push(operation) });
    const root = fixture.root;
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    await fs.cp(path.join(root, 'src'), path.join(source, 'src'), { recursive: true });
    const env = { ...process.env, BUN_INSTALL: path.join(root, 'bun'), BUN_INSTALL_CACHE_DIR: path.join(root, 'cache'), PATH: `${path.join(root, 'bun/bin')}:${process.env.PATH}` };
    const version = '0.0.0-synthetic';
    await fs.writeFile(path.join(source, 'package.json'), JSON.stringify({ name: '@link-assistant/hive-mind', version, type: 'module', bin: { hive: 'src/cli/hive.mjs', 'hive-manager': 'src/hive-manager/cli.sh' }, files: ['src', '!src/native-codex/runtime'] }));
    await fs.mkdir(path.join(source, 'src/cli'), { recursive: true });
    await fs.writeFile(path.join(source, 'src/cli/hive.mjs'), `#!/usr/bin/env node\nconsole.log('${version}');\n`, { mode: 0o755 });
    await fs.mkdir(path.join(source, 'src/hive-manager'));
    await fs.writeFile(path.join(source, 'src/hive-manager/cli.sh'), `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
    const recipe = JSON.parse(await fs.readFile(path.join(source, 'src/native-codex/recipe.json'), 'utf8'));
    for (const name of ['verify-agent-runtime.mjs', ...new Set(['0.164.0', recipe.version].map(value => `codex-stock-skills-${value}.json`)), 'install-native-gemini.mjs', 'install-native-codex.mjs', 'native-gemini/recipe/manifest.json']) {
      const target = path.join(source, 'src', name);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, '{}\n');
    }
    // Issue #4050: the assembled runtime stays in the source tree; the installer
    // packs the current platform's variant from it with the real packaging script.
    await fs.cp(fixture.runtime, path.join(source, 'src/native-codex/runtime', `linux-${process.arch}`), { recursive: true });
    const other = process.arch === 'x64' ? 'arm64' : 'x64';
    const otherRoot = path.join(source, 'src/native-codex/runtime', `linux-${other}`);
    await fs.mkdir(otherRoot, { recursive: true });
    for (const name of ['codex', 'manifest.json']) await fs.writeFile(path.join(otherRoot, name), '{}\n');
    await fs.mkdir(path.join(source, 'scripts', 'lib'), { recursive: true });
    for (const name of ['native-codex-packages.mjs', 'check-npm-tarball-size.mjs', 'lib/npm-installable.mjs', 'publish-failure-classifier.mjs', 'publish-to-npm.mjs']) await fs.copyFile(path.join(repository, 'scripts', name), path.join(source, 'scripts', name));

    const stock = path.join(root, 'stock');
    await fs.mkdir(path.join(stock, 'bin'), { recursive: true });
    await fs.writeFile(path.join(stock, 'bin/codex.js'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    const packStock = async (version, destination) => {
      await fs.mkdir(destination);
      await fs.writeFile(path.join(stock, 'package.json'), JSON.stringify({ name: '@openai/codex', version, bin: { codex: 'bin/codex.js' } }));
      const { stdout } = await run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', destination], env, stock);
      return path.join(destination, stdout.trim());
    };
    const docker = await fs.readFile(path.join(repository, layout), 'utf8');
    const nativeInstall = docker.match(/BUN_INSTALL=\/home\/box\/\.hive-native bun install ([^\n]*?)"@openai\/codex@\$\{codex_version\}"/u);
    const stockInstall = docker.match(/bun install ([^\n]*?)"@openai\/codex@\$\{CODEX_CLI_VERSION\}"/u);
    const stockVersion = docker.match(/^ARG CODEX_CLI_VERSION=(\S+)$/mu)?.[1];
    assert.ok(nativeInstall && stockInstall && stockVersion, `${layout} must install the reviewed and rolling Codex versions in separate Bun roots.`);
    const nativeEnv = { ...env, BUN_INSTALL: path.join(root, '.hive-native') };
    const nativeArchive = await packStock(recipe.version, path.join(root, 'native-archive'));
    const stockArchive = await packStock(stockVersion, path.join(root, 'stock-archive'));
    await run(bun, ['install', ...nativeInstall[1].trim().split(/\s+/u), nativeArchive], nativeEnv, root);
    await run('bash', [path.join(repository, 'scripts/install-image-package.sh'), source], { ...env, HIVE_MIND_BUILD_CUSTOM_CODEX: 'true' }, root);

    const installed = path.join(env.BUN_INSTALL, 'install/global/node_modules');
    const nativeUpstreamRoot = path.join(nativeEnv.BUN_INSTALL, 'install/global/node_modules/@openai/codex');
    const hiveRoot = path.join(installed, '@link-assistant/hive-mind');
    const resolved = await run('bash', [path.join(repository, 'scripts/docker-hive-source.sh')], env, root);
    assert.equal(resolved.stdout.trim(), path.join(hiveRoot, 'src'));
    const stockMetadata = await fs.stat(path.join(nativeUpstreamRoot, 'package.json'));
    const nativeBinary = path.join(installed, `@link-assistant/hive-mind-native-codex-linux-${process.arch}`, 'runtime', `linux-${process.arch}`, 'codex');
    await assert.rejects(fs.lstat(path.join(hiveRoot, 'src/native-codex/runtime')), { code: 'ENOENT' }, 'The main package must not carry native executables.');
    await assert.rejects(fs.lstat(path.join(installed, `@link-assistant/hive-mind-native-codex-linux-${other}`)), { code: 'ENOENT' }, "Only the image's own platform variant is installed.");
    const payload = await fs.stat(nativeBinary);
    console.log(JSON.stringify({ layout, stockMetadataLinks: stockMetadata.nlink, nativePayloadLinks: payload.nlink }));
    assert.equal(stockMetadata.nlink, 1, 'Pinned stock metadata must have independent cache bytes.');
    assert.equal(payload.nlink, 1, 'Variant native payloads must have independent bytes.');
    const api = await import(pathToFileURL(path.join(hiveRoot, 'src/lib/agents/native/native-codex-command.mjs')));
    const command = path.join(nativeEnv.BUN_INSTALL, 'bin/codex');
    const stockBefore = await fs.readFile(path.join(nativeUpstreamRoot, 'bin/codex.js'));
    const ready = await api.installNativeCodexCommand({ command });
    assert.equal((await api.verifyNativeCodexCommand({ command })).entrypoint, ready.entrypoint);
    const selected = await fs.lstat(command);
    assert.equal((await api.installNativeCodexCommand({ command })).entrypoint, ready.entrypoint);
    assert.equal((await fs.lstat(command)).ino, selected.ino);
    assert.deepEqual(await fs.readFile(path.join(nativeUpstreamRoot, 'bin/codex.js')), stockBefore);

    // Re-run a later production global install's backend without network access.
    // Existing verified bytes and the activated command must stay independent.
    await run(bun, ['install', ...stockInstall[1].trim().split(/\s+/u), stockArchive], env, root);
    const rolling = await api.verifyStockCodexCommand({ command: path.join(env.BUN_INSTALL, 'bin/codex') });
    assert.equal(rolling.version, stockVersion);
    assert.equal((await fs.stat(path.join(rolling.root, 'package.json'))).nlink, 1);
    assert.equal((await fs.stat(nativeBinary)).nlink, 1);
    assert.equal((await fs.stat(nativeBinary)).ino, payload.ino);
    assert.equal((await fs.stat(path.join(nativeUpstreamRoot, 'package.json'))).nlink, 1);
    assert.equal((await fs.lstat(command)).ino, selected.ino);
    assert.equal((await api.installNativeCodexCommand({ command })).entrypoint, ready.entrypoint);
    console.log(`PASS: ${layout} installs real-Bun packages with independent bytes and activates the verified native generation idempotently.`);
  }
} finally {
  for (const operation of cleanup.reverse()) await operation();
}
