#!/usr/bin/env node
/** Required packaged-image stock gate. No auth, inference, repair or downloads. */
import assert from 'node:assert/strict';
import { lstat, readFile, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { CODEX_STOCK_SKILLS } from './lib/agents/codex/stock/skills.mjs';
import { executeVersionProbe, probeEnvironment, withRuntimeProbe } from './lib/agents/runtime-probe.mjs';
import { probeCodexStock } from './lib/agents/codex/runtime-probe.mjs';
import { runAgentConfigAudit } from './lib/agents/config/audit.mjs';
import { verifyNativeGeminiCommand } from './lib/agents/native/native-gemini-command.mjs';
import { isStockCodexAllowed, verifyNativeCodexCommand, verifyStockCodexCommand } from './lib/agents/native/native-codex-command.mjs';
import { parseCliVersion, rememberInstalledCodexStock } from './lib/agents/cli/agentic-cli-updater.mjs';
import { agentCliPrunesOrphanSnapshots } from './lib/agents/version-gates.mjs';

const require = createRequire(import.meta.url);
const geminiRecipe = require('./native-gemini/recipe/manifest.json');

export async function verifyToolDataRuntimeVersions({ homeDir, cwd, agentCommand = 'agent', opencodeCommand = 'opencode', geminiCommand = 'gemini', qwenCommand = 'qwen', rgCommand = 'rg', searchPath, env = {}, verifyImageVersions = false }) {
  const rolling = env.HIVE_MIND_IMAGE_NATIVE_BIN && !verifyImageVersions;
  for (const [command, expected] of [
    [agentCommand, env.HIVE_MIND_AGENT_CLI_VERSION ?? '0.30.0'],
    [opencodeCommand, env.HIVE_MIND_OPENCODE_VERSION ?? '2.6.7'],
    [geminiCommand, env.HIVE_MIND_GEMINI_CLI_VERSION ?? geminiRecipe.version],
    [qwenCommand, env.HIVE_MIND_QWEN_CODE_VERSION ?? '0.31.1'],
  ]) {
    const { stdout } = await executeVersionProbe(command, { env: probeEnvironment(homeDir, searchPath), cwd, maxBuffer: 64 * 1024 });
    const version = command === opencodeCommand ? stdout.trim().replace(/^opencode v/u, '') : stdout.trim();
    if (rolling) assert.match(version, /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u, 'Installed data-storage CLI did not report a version.');
    else assert.equal(version, expected, 'Installed data-storage CLI version differs from the pinned runtime.');
    if (command === agentCommand) assert.ok(agentCliPrunesOrphanSnapshots(version), 'Installed Agent is older than its snapshot cleanup minimum.');
  }
  const { stdout } = await executeVersionProbe(rgCommand, { env: probeEnvironment(homeDir, searchPath), cwd, maxBuffer: 16 * 1024 });
  assert.match(stdout, /^ripgrep \d+\.\d+\.\d+\b/u, 'Installed Agent search runtime is missing or unusable.');
}

export const REQUIRED_DOOD_MOUNT_RELATIVE_PATHS = Object.freeze(['.claude', '.claude.json', '.codex', '.gemini', '.gemini/antigravity-cli', '.config/antigravity', '.qwen', '.local/share/link-assistant-agent', '.config/link-assistant-agent', '.local/share/opencode', '.config/opencode', '.agents', '.config/gh', '.config/git', '.hive-mind', '.start-command']);

const unescapeMountInfoField = value => value.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));

export async function verifyCodexAuthLink({ homeDir = os.homedir(), env = {}, lstatImpl = lstat, statImpl = stat } = {}) {
  const codexHome = env.CODEX_HOME || path.join(homeDir, '.codex');
  const authPath = path.join(codexHome, 'auth.json');
  let info;
  try {
    info = await lstatImpl(authPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (!info.isSymbolicLink()) return;
  try {
    await statImpl(authPath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`Codex auth symlink at ${authPath} is dangling; remove or re-authenticate before launching tasks.`, { cause: error });
    }
    throw error;
  }
}

export async function verifyDoodMountBacking({ homeDir = os.homedir(), mountInfoPath = '/proc/self/mountinfo', mountInfoContent, readFileImpl = readFile, detectDood = false, dockerHost = 'unix:///var/run/docker.sock' } = {}) {
  const raw = mountInfoContent ?? (await readFileImpl(mountInfoPath, 'utf8'));
  const mountPoints = new Map();
  for (const line of raw.split(/\r?\n/u)) {
    const [fields, details] = line.split(' - ', 2);
    const target = fields.split(' ')[4];
    const filesystem = details?.split(' ')[0];
    if (target && filesystem) mountPoints.set(unescapeMountInfoField(target), filesystem);
  }
  if (detectDood) {
    const socket = /^unix:\/\/(\/.*)$/u.exec(dockerHost)?.[1];
    if (!socket || (!mountPoints.has(socket) && !mountPoints.has(socket.replace(/^\/var\/run\//u, '/run/')))) return;
  }

  const state = path.posix.resolve(homeDir, '.hive-mind');
  const isBacked = target => {
    for (let candidate = target; candidate !== '/'; candidate = path.posix.dirname(candidate)) {
      const filesystem = mountPoints.get(candidate);
      if (filesystem === 'overlay' && target.startsWith(state)) return false;
      if (filesystem) return filesystem !== 'tmpfs' && filesystem !== 'ramfs';
    }
    return false;
  };
  const required = [...REQUIRED_DOOD_MOUNT_RELATIVE_PATHS.map(rel => path.posix.resolve(homeDir, rel)), '/tmp/start-command/logs'];
  required.push(path.posix.join(state, 'state/solve-locks'));
  const missing = required.filter(target => !isBacked(target));
  if (missing.length > 0) {
    const guidance = missing.some(target => target.startsWith(state)) ? ' Bind <state-dir>/hive at /home/box/.hive-mind. Back up legacy state and use hive-manager deploy migrate-state host or container before redeploying.' : '';
    throw new Error(`Missing DooD mounts for official app folders: ${missing.join(', ')}${guidance}`);
  }
}

/** Baseline and catalog probes, also exercised with isolated unit-test CLIs. */
export function verifyAgentRuntimeBaseline(options) {
  return verifyRuntime(options, false);
}

/** Audit selected roots and admit the installed Codex command before probing it. */
export function verifyAgentRuntime({ homeDir, env = homeDir === undefined ? process.env : {}, ...options } = {}) {
  return verifyRuntime({ ...options, homeDir, env }, true);
}

async function verifyRuntime({ homeDir = os.homedir(), env = {}, codexCommand = 'codex', claudeCommand = 'claude', agentCommand = 'agent', opencodeCommand = 'opencode', geminiCommand = 'gemini', qwenCommand = 'qwen', reportPhase = () => {}, verifyImageVersions = false, verifyDoodMounts = false, detectDood = false } = {}, requireAdmission) {
  if (requireAdmission) {
    reportPhase('Codex auth symlink check');
    await verifyCodexAuthLink({ homeDir, env });
  }
  const requireDoodMounts = verifyDoodMounts || env.HIVE_MIND_VERIFY_DOOD_MOUNTS === '1';
  if (requireDoodMounts || detectDood) {
    reportPhase('DooD official app mount check');
    await verifyDoodMountBacking({ homeDir, detectDood: !requireDoodMounts, dockerHost: env.DOCKER_HOST });
  }
  const auditOptions = { homeDir, env, codexCommand, autoRepair: false, requireClean: true };
  reportPhase('global configuration audit');
  await runAgentConfigAudit(auditOptions);
  const searchPath = env.PATH ?? process.env.PATH;
  const selected = { command: codexCommand, searchPath, env };
  let codexRuntime;
  let nativeRuntime;
  if (requireAdmission) {
    reportPhase('Codex command admission');
    const stock = isStockCodexAllowed(env) ? await verifyStockCodexCommand(selected) : null;
    if (!stock || env.HIVE_MIND_BUILD_CUSTOM_CODEX === 'true') nativeRuntime = await verifyNativeCodexCommand(selected);
    codexRuntime = stock ?? nativeRuntime;
  }
  await withRuntimeProbe(async context => {
    reportPhase('Claude Code version probe');
    const { stdout } = await executeVersionProbe(claudeCommand, { ...context, maxBuffer: 64 * 1024 });
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? \(Claude Code\)$/u.test(stdout.trim())) throw new Error('Installed Claude Code returned an invalid version label.');
    if (verifyImageVersions) {
      assert.equal(stdout.trim(), `${env.HIVE_MIND_CLAUDE_CODE_VERSION} (Claude Code)`);
      assert.equal(codexRuntime?.version, env.HIVE_MIND_CODEX_CLI_VERSION);
      const { stdout: copilot } = await executeVersionProbe('copilot', { ...context, maxBuffer: 64 * 1024 });
      assert.equal(parseCliVersion(copilot), env.HIVE_MIND_COPILOT_CLI_VERSION);
    }

    reportPhase('Codex version and stock catalog probe');
    const version = codexRuntime?.version ?? CODEX_STOCK_SKILLS.cliVersion.slice('codex-cli '.length);
    const manifest = codexRuntime?.stock ? undefined : CODEX_STOCK_SKILLS;
    if (manifest && manifest.cliVersion !== `codex-cli ${version}`) throw new Error('The bundled Codex stock manifest must match the packaged native runtime.');
    const stock = await probeCodexStock(codexRuntime?.entrypoint ?? codexCommand, context, { version, manifest });
    if (nativeRuntime && codexRuntime?.stock) {
      await withRuntimeProbe(nativeContext => probeCodexStock(nativeRuntime.entrypoint, nativeContext, { version: nativeRuntime.version, manifest: CODEX_STOCK_SKILLS }), searchPath);
    }

    reportPhase('disposable Codex configuration audit');
    const { home, cwd } = context;
    await writeFile(path.join(home, '.codex/config.toml'), '[features]\nremote_plugin = false\nplugins = false\napps = false\n');
    await runAgentConfigAudit({ tool: 'codex', homeDir: home, codexStockManifest: stock, autoRepair: false, requireClean: true });
    reportPhase('native Gemini command admission');
    await verifyNativeGeminiCommand({ command: geminiCommand, searchPath });
    reportPhase('data-storage runtime probes');
    await verifyToolDataRuntimeVersions({ homeDir: home, cwd, agentCommand, opencodeCommand, geminiCommand, qwenCommand, searchPath, env, verifyImageVersions });
    reportPhase('global configuration recheck');
    await runAgentConfigAudit({ ...auditOptions, codexStockManifest: codexRuntime?.stock ? stock : undefined });
  }, searchPath);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let phase;
  try {
    await verifyAgentRuntime({
      reportPhase: value => (phase = value),
      verifyImageVersions: process.argv.includes('--verify-image-versions'),
      verifyDoodMounts: process.argv.includes('--verify-dood-mounts'),
      detectDood: process.platform === 'linux',
    });
    if (process.argv.includes('--record-codex-stock')) await rememberInstalledCodexStock();
    console.log('Installed agent runtimes, global configuration and Codex stock skills verified.');
  } catch (error) {
    console.error('Installed agent runtime verification failed. Check the installed runtimes and restore a verified clean baseline.');
    if (error?.message && ['Codex auth symlink', 'Missing DooD mounts'].some(prefix => error.message.startsWith(prefix))) {
      console.error(error.message);
    }
    if (process.env.HIVE_MIND_AGENT_RUNTIME_DEBUG === '1' && phase) console.error(`Runtime verification stopped during ${phase}.`);
    process.exitCode = 1;
  }
}
