import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import semver from 'semver';
import { AGENTIC_CLI_TARGETS, parseCliVersion } from '../../lib/agents/cli/agentic-cli-updater.mjs';
import { hosts } from '../../lib/git-hosting/hosts.mjs';
import { credentials } from '../../lib/git-hosting/transport.mjs';
import { getProvider } from '../../lib/git-hosting/index.mjs';
import { assertGhAuthenticatedInToolEnv } from '../../lib/github/auth/tool-env-gh-auth.mjs';

const exec = promisify(execFile);
const targets = new Map(AGENTIC_CLI_TARGETS.map(t => [t.id, t]));
const pins = { claude: 'CLAUDE_CODE', codex: 'CODEX_CLI', agent: 'AGENT_CLI', gemini: 'GEMINI_CLI', qwen: 'QWEN_CODE', copilot: 'COPILOT_CLI', opencode: 'OPENCODE' };
const versions = [
  'node',
  'bun',
  'npm',
  '$',
  'start-agent',
  'git',
  'docker',
  'tmux',
  'screen',
  'bash',
  ...Object.values(hosts)
    .map(h => h.cliTool)
    .filter(Boolean),
  ...AGENTIC_CLI_TARGETS.map(t => t.binary),
];
const split = value => (value ? value.split(',').map(v => v.trim()) : []);

export function helperPins(spec) {
  const selected = {};
  for (const entry of split(spec)) {
    const [id, version, ...extra] = entry.split('@');
    const target = targets.get(id);
    if (!target || !id.startsWith('gh-') || target.package !== id || !version || semver.valid(version) !== version || extra.length || selected[id]) throw new Error('Expected unique registered gh- helpers with exact versions. Drain before changing global components.');
    selected[id] = version;
  }
  return selected;
}

// Some npm packages use a shell/JavaScript polyglot that fails under
// dash. Invoke those JavaScript files via Node from the private bin only.
async function helperEntry(dir, id) {
  const pkg = join(dir, 'node_modules', id);
  const executable = await realpath(join(dir, 'node_modules/.bin', id));
  if (!executable.startsWith(pkg + '/')) throw new Error('Invalid staged helper path');
  const wrapper = /\.[cm]?js$/.test(executable) && (await readFile(executable, 'utf8')).startsWith('#!/usr/bin/env sh\n') ? '#!/bin/sh\nexec node "${0%/*}/../node_modules/.bin/' + id + '" "$@"\n' : null;
  return { pkg, executable, wrapper, bin: join(dir, 'bin', id) };
}

// Expose only explicitly selected executables. Transitive .bin entries must
// never shadow the manager, bot or worker runtime.
export async function stageHelpers(root, helpers, run = exec) {
  if (!Object.keys(helpers).length) return;
  const dir = join(root, '.hive-helpers');
  await mkdir(dir);
  await run('npm', ['install', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund', ...Object.entries(helpers).map(([id, v]) => id + '@' + v)], { timeout: 300000 });
  await mkdir(join(dir, 'bin'));
  for (const id of Object.keys(helpers)) {
    const { bin, wrapper } = await helperEntry(dir, id);
    if (wrapper) await writeFile(bin, wrapper, { flag: 'wx', mode: 0o700 });
    else await symlink(join('../node_modules/.bin', id), bin);
  }
}

export async function verifyHelpers(root, helpers, env, run = exec) {
  const dir = join(root, '.hive-helpers');
  for (const [id, version] of Object.entries(helpers)) {
    const { pkg, executable, wrapper, bin } = await helperEntry(dir, id);
    const meta = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'));
    const valid = wrapper ? (await readFile(bin, 'utf8')) === wrapper : (await realpath(bin)) === executable;
    if (meta.name !== id || meta.version !== version || !valid || (await versionOf(id, env, run)) !== version) throw new Error('Staged helper mismatch for ' + id);
  }
}

async function versionOf(tool, env, run) {
  const result = await run(tool, [tool === 'tmux' ? '-V' : '--version'], { env, timeout: 10000, maxBuffer: 65536 }).catch(() => null);
  const output = [result?.stdout, result?.stderr].join(' ');
  return parseCliVersion(output) || output.match(/\b\d+\.\d+[a-z]?\b/)?.[0] || 'unknown';
}

async function authenticate(name, env, run) {
  if (name === 'github') return assertGhAuthenticatedInToolEnv({ toolEnv: env, tool: 'controller', run });
  if (name === 'gitlab' && !credentials(name, env).token) return run('glab', ['auth', 'status', '--hostname', hosts.gitlab.hostname], { env, timeout: 30000 });
  if (!credentials(name, env).token) throw new Error('Missing provider credentials');
  await getProvider(name, { env, apiOnly: true }).verifyAuth();
}

export async function readiness(env, { run = exec, auth = authenticate, full = false, helpers = {} } = {}) {
  const selectedHosts = env.HIVE_MIND_CONTROLLER_HOSTS ? split(env.HIVE_MIND_CONTROLLER_HOSTS) : Object.keys(hosts).filter(name => name === 'github' || credentials(name, env).token);
  const selectedTools = split(env.HIVE_MIND_CONTROLLER_TOOLS);
  if (selectedHosts.some(name => !Object.hasOwn(hosts, name)) || selectedTools.some(id => !targets.has(id))) throw new Error('Unknown selected host or tool');
  const report = { hosts: {}, tools: {}, desiredTools: {}, toolAuth: {}, failures: [] };
  for (const name of selectedHosts) {
    try {
      await auth(name, env, run);
      report.hosts[name] = 'authenticated';
    } catch {
      report.hosts[name] = 'authentication failed';
      report.failures.push(name);
    }
  }
  for (const tool of full ? versions : selectedTools.map(id => targets.get(id).binary)) report.tools[tool] = await versionOf(tool, env, run);
  for (const tool of Object.keys(report.tools)) report.desiredTools[tool] = helpers[tool] || env['HIVE_MIND_' + (pins[tool] || tool.toUpperCase().replaceAll('-', '_')) + '_VERSION'] || 'unknown';
  for (const id of selectedTools) {
    const { binary } = targets.get(id);
    const args = { codex: ['login', 'status'], claude: ['auth', 'status', '--json'] }[id];
    const desired = report.desiredTools[binary];
    try {
      if (report.tools[binary] === 'unknown' || (desired !== 'unknown' && desired !== report.tools[binary])) throw new Error('Version unavailable or mismatched');
      if (args) {
        const { stdout, stderr } = await run(binary, args, { env, timeout: 30000, maxBuffer: 65536 });
        // Codex prints login status to stderr on some releases. Never copy
        // either stream to the report, even when the command exits zero.
        const authenticated = id === 'claude' ? JSON.parse(stdout)?.loggedIn === true : /^Logged in (?:using|with) [^\r\n]+$/i.test([stdout, stderr].join('\n').trim());
        if (!authenticated) throw new Error('Login unconfirmed');
      }
      report.toolAuth[id] = args ? 'authenticated' : 'unknown until task launch';
    } catch {
      report.toolAuth[id] = 'version or authentication failed';
      report.failures.push(id);
    }
  }
  return report;
}
