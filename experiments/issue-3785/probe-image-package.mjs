// Exercise the image's package installer in disposable Bun storage, then run
// the installed verifier against the actual network-disabled Codex binary.
// Claude --version is local; this is not a full release-image lifecycle test.
import { installedHiveSource } from '../../scripts/lib/mounted-native-runtime.mjs';
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, realpath, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
const execute = promisify(execFile);
const root = await mkdtemp(path.join(os.tmpdir(), 'hive-3785-package-'));
const label = `hive-3785-package=${process.pid}`;
const binary = process.env.CODEX_PROBE_BINARY || path.resolve('experiments/issue-3785/native-codex/stock-cli/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex');
const env = { ...process.env, BUN_INSTALL: path.join(root, 'bun'), PATH: `${path.join(root, 'bun/bin')}:${process.env.PATH}` };
try {
  const { stdout: bin } = await execute('bun', ['pm', 'bin', '-g'], { env });
  assert.equal(bin.trim(), path.join(root, 'bun/bin'), 'Bun global install must be disposable before invoking the installer');
  await execute('bash', ['scripts/install-image-package.sh', process.cwd()], { env, maxBuffer: 1024 * 1024 });
  // Docker installs more global tools after Hive Mind. Its dependency must
  // remain usable after the installer's temporary archive is removed.
  await execute('bun', ['install', '--global', '--ignore-scripts'], { env, maxBuffer: 1024 * 1024 });
  const installed = await realpath(path.join(root, 'bun/bin/hive'));
  const source = await installedHiveSource(installed);
  assert.ok(installed.startsWith(`${root}/`), 'installed package must not resolve into the checkout or host global installation');
  await execute('bun', ['install', '-g', '@google/gemini-cli@0.65.0'], { env, maxBuffer: 1024 * 1024 });
  await execute('node', [path.join(source, 'install-native-gemini.mjs')], { env, maxBuffer: 1024 * 1024 });
  // Later operational-tool updates must not silently replace the activated
  // native command with the stock package-manager entrypoint.
  await execute('bun', ['install', '-g', '--ignore-scripts', 'gh-upload-log@latest'], { env, maxBuffer: 1024 * 1024 });
  const modulePath = path.join(source, 'verify-agent-runtime.mjs');
  const { verifyAgentRuntime } = await import(pathToFileURL(modulePath).href);
  const proxy = path.join(root, 'codex.mjs');
  await writeFile(
    proxy,
    `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { installedHiveSource } from '../../scripts/lib/mounted-native-runtime.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
const version = process.argv.includes('--version');
const args = ['run', '--rm', '-i', '--label', ${JSON.stringify(label)}, '--cgroup-parent', '/', '--pids-limit', '64', '--network', 'none', '--user', process.getuid() + ':' + process.getgid(), '--ulimit', 'data=536870912:536870912', '--mount', ${JSON.stringify(`type=bind,source=${binary},target=/usr/local/bin/codex,readonly`)}, '-e', 'TOKIO_WORKER_THREADS=2'];
if (!version) {
  const fixture = path.dirname(process.env.HOME);
  assert.ok(fixture.startsWith('/tmp/hive-stock-gate-'), 'only disposable gate state may be mounted');
  args.push('--mount', 'type=bind,source=' + fixture + ',target=' + fixture, '-w', process.cwd());
  for (const key of ['HOME', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) args.push('-e', key + '=' + process.env[key]);
} else args.push('-e', 'HOME=/tmp/pristine-version-home', '-e', 'CODEX_HOME=/tmp/pristine-version-home/.codex');
args.push('alpine:3.22', '/usr/local/bin/codex', ...process.argv.slice(2));
const result = spawnSync('docker', args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
    { mode: 0o700 }
  );
  const home = path.join(root, 'global-home');
  await mkdir(path.join(home, '.codex'), { recursive: true });
  await writeFile(path.join(home, '.codex/config.toml'), '[features]\nremote_plugin = false\n');
  // Match the image's explicit policy, including settings that prevent a
  // pristine home from rehydrating account-synced capabilities at startup.
  const { CLAUDE_CLOUD_DISABLE_SETTINGS, CLAUDE_CLOUD_DISABLE_ENV } = await import(pathToFileURL(path.join(source, 'lib/agents/claude/cloud-policy.mjs')));
  await mkdir(path.join(home, '.claude'));
  await writeFile(path.join(home, '.claude/settings.json'), JSON.stringify({ ...CLAUDE_CLOUD_DISABLE_SETTINGS, env: CLAUDE_CLOUD_DISABLE_ENV }) + '\n');
  await verifyAgentRuntime({ homeDir: home, codexCommand: proxy, geminiCommand: path.join(root, 'bun/bin/gemini') });
  console.log('Verified: disposable Bun installation contains the branch package, stock manifest and required runtime verifier.');
  console.log('Its installed verifier passed with the real offline Codex stock tree and local Claude version check.');
  console.log('This does not verify release-image boot, persisted-state migration, auth/history or daemon lifecycle gates.');
} finally {
  const { stdout } = await execute('docker', ['ps', '-aq', '--filter', `label=${label}`]);
  const containers = stdout.trim().split(/\s+/).filter(Boolean);
  if (containers.length) await execute('docker', ['rm', '-f', ...containers]);
  await rm(root, { recursive: true, force: true });
}
