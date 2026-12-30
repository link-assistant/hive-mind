/**
 * @hive-mind-test-suite default,pr-essential
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { convertLegacyProfile } from '../src/hive-manager/legacy-profile.mjs';
import { processSample } from '../src/hive-manager/host-report.mjs';
import { evaluateTrials } from '../src/hive-manager/proxy/matrix.mjs';
import { runHiveManager } from '../src/hive-manager/index.mjs';
import { once } from 'node:events';

const cli = fileURLToPath(new URL('../src/hive-manager/cli.sh', import.meta.url));
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'manager-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  writeFileSync(join(home, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const run = (...args) => spawnSync('bash', [cli, ...args], { encoding: 'utf8', env: { HOME: home, PATH: home + ':' + process.env.PATH } });
  return { home, run };
}

test('local defaults and isolated host mounts protect both audit trees', t => {
  const { home, run } = fixture(t);
  for (const tool of ['.claude', '.codex']) mkdirSync(join(home, tool));
  writeFileSync(join(home, '.claude.json'), '{}');
  const preview = (...args) => run('deploy', '--local', '--dry-run', '--setup', ...args, 'apply');
  const result = preview('--auth-mode', 'host', '--antigravity-auth', 'separate');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(home + '/.local/bin/hive-mind-shell'));
  assert.match(result.stdout, /target=\/var\/run\/docker.sock/);
  assert.ok(result.stdout.includes(home + '/.hive-mind/gh'));
  for (const [tool, dirs] of Object.entries({ claude: ['agents', 'plugins', 'skills', 'commands', 'rules', 'output-styles'], codex: ['plugins', '.tmp', 'skills', 'prompts'] })) {
    assert.ok(result.stdout.includes(home + '/.' + tool + '\\,target=/home/box/.' + tool));
    for (const dir of dirs) assert.ok(result.stdout.includes(home + '/.hive-mind/overlay-' + tool + '-' + dir + '\\,target=/home/box/.' + tool + '/' + dir));
  }
  assert.equal(existsSync(join(home, '.hive-mind')), false);
  symlinkSync(home, join(home, '.claude', 'agents'));
  assert.notEqual(preview('--claude-auth', 'host').status, 0);
  const dind = preview('--variant', 'dind', '--auth-mode', 'separate');
  assert.match(dind.stdout, /--privileged/);
  assert.doesNotMatch(dind.stdout, /docker.sock/);
  for (const args of [['--reset-docker'], ['--isolation-mode', 'dind'], ['--auth-mode', 'bad']]) assert.notEqual(preview(...args).status, 0);
  assert.notEqual(run('--host', 'example', 'deploy', '--local', 'status').status, 0);
  assert.notEqual(run('deploy', '--local', 'reboot', '--confirm').status, 0);
  assert.notEqual(run('deploy', 'interactive-login', 'github').status, 0);
  assert.equal(run('deploy', '--dry-run', 'proxy', 'remove').status, 0);
});

test('legacy import validates before private writes and never echoes credentials', t => {
  const { home, run } = fixture(t);
  const input = join(home, 'legacy');
  const dir = join(home, 'profile');
  const bot = 'TELEGRAM_BOT_TOKEN: private-marker\nTELEGRAM_ALLOWED_CHATS:\n  -1001\n  -1002\nTELEGRAM_HIVE_OVERRIDES:\n  --once\nTELEGRAM_SOLVE_OVERRIDES:\n  --verbose\n';
  const source = 'SERVER_PASS: private-marker\nHIVE_TELEGRAM_BOT_CONFIGURATION: "\n' + bot + '"\nMTPROXY_ENGINE: classic\n';
  for (const invalid of ['MTPROXY_PORT: 99999', 'HIVE_MIND_DISK_THRESHOLD: x', 'UNKNOWN: private-marker']) {
    writeFileSync(input, source + invalid);
    const result = run('import-lenv', input, dir, '--apply');
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /private-marker/);
  }
  writeFileSync(input, source);
  assert.equal(run('import-lenv', input, dir).status, 0);
  assert.equal(existsSync(dir), false);
  const result = run('import-lenv', input, dir, '--apply');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /private-marker/);
  const file = join(dir, 'telegram.lino');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, 'utf8'), bot);
  assert.notEqual(run('import-lenv', input, dir, '--apply').status, 0);
});

test('optional legacy auth, jump and MTProxy settings stay separated', t => {
  const { home, run } = fixture(t);
  const secret = 'ab'.repeat(16);
  const source = ['HIVE_TELEGRAM_BOT_CONFIGURATION: "', 'TELEGRAM_BOT_TOKEN: private-marker', 'TELEGRAM_ALLOWED_CHATS: -1001', '"', 'JUMP_USER: user', 'JUMP_PASS: discarded', 'JUMP_HOST: bastion', 'JUMP_PORT: 2222', 'HIVE_MIND_AUTH_MODE: separate', 'HIVE_MIND_CLAUDE_JSON_AUTH: /private/file', 'HIVE_MIND_CODEX_AUTH: host', 'MTPROXY_ENGINE: mtg', 'MTPROXY_IMAGE: example/mtg:latest', 'MTPROXY_FRONTING_HOST: example.invalid', 'MTPROXY_SECRET: ' + secret].join('\n');
  const files = convertLegacyProfile(source);
  assert.match(files.profile, /auth-mode=separate\nclaude-json-auth=\/private\/file\ncodex-auth=host/);
  assert.deepEqual(JSON.parse(files['proxy.json']), { engine: 'mtg', mtgImage: 'example/mtg:latest', frontingHost: 'example.invalid' });
  assert.equal(files['proxy.secret'], secret + '\n');
  assert.ok(!JSON.stringify(files).includes('discarded'));
  for (const invalid of ['JUMP_PORT: 0', 'HIVE_MIND_AUTH_MODE: /unsafe', 'MTPROXY_SECRET: bad']) {
    assert.throws(() => convertLegacyProfile(source.replace(new RegExp(invalid.split(':')[0] + ': .*'), invalid)));
  }
  const input = join(home, 'input');
  const dir = join(home, 'output');
  writeFileSync(input, source);
  const result = run('import-lenv', input, dir, '--apply');
  assert.ok(!(result.stdout + result.stderr).includes(secret));
  if (process.getuid() === 0) {
    assert.equal(result.status, 0);
    assert.equal(statSync(join(dir, 'proxy.secret')).mode & 0o777, 0o600);
  } else {
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(dir), false);
  }
});

test('the terminal preserves the matrix approval for apply and rollback', t => {
  const { home, run } = fixture(t);
  const knownGood = join(home, 'baseline');
  const config = join(home, 'matrix.json');
  writeFileSync(knownGood, 'running=true\n');
  writeFileSync(config, JSON.stringify({ network: 'lab', publicHost: 'proxy.invalid', knownGood, secretFile: 'key', sessionFile: 'session', credentials: 'api', candidates: ['broken', 'passing'], reportDir: home }));
  // Keep the real CLI and terminal sanitizer. Replace only the nested commands.
  writeFileSync(
    join(home, 'bash'),
    `#!/bin/sh
set -eu
if [ "$1" = -c ]; then exec /bin/bash "$@"; fi
case "$2" in
  proxy-matrix) exec /bin/bash "$@" ;;
  proxy-test)
    if [ -f "$HOME/broken" ]; then exit 1; fi
    echo '{"route":"proxy","text":true,"document":32768,"photo":363,"cleaned":true}' ;;
  deploy)
    case "$6" in
      compare) test ! -f "$HOME/broken" && test ! -f "$HOME/passing" && grep -qx running=true ;;
      --candidate)
        case "$8" in
          trial-plan) echo "$7" ;;
          --trial-id) test "\${10}" = trial && grep -qx "$7" && echo "$9" > "$HOME/$7" ;;
          *) exit 1 ;;
        esac ;;
      --trial-id)
        test "$8" = rollback
        for candidate in broken passing; do
          if [ -f "$HOME/$candidate" ]; then grep -qx "$7" "$HOME/$candidate" && mv "$HOME/$candidate" "$HOME/$candidate.restored"; exit; fi
        done
        exit 1 ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );
  const preview = run('proxy-matrix', config);
  assert.equal(preview.status, 0, preview.stderr);
  const { approval } = JSON.parse(preview.stdout);
  assert.match(approval, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(run('proxy-matrix', config, '--apply', 'sha256:' + '0'.repeat(64)).status, 0);
  assert.equal(existsSync(join(home, 'broken.restored')), false);
  const applied = run('proxy-matrix', config, '--apply', approval);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).best, 'passing');
  for (const candidate of ['broken', 'passing']) assert.ok(existsSync(join(home, candidate + '.restored')));
});

test('matrix ranks only passing candidates and restores after failure', async () => {
  let active = null;
  const operations = {
    compare() {
      assert.equal(active, null);
    },
    trial(plan) {
      active = plan.candidate;
    },
    rollback() {
      active = null;
    },
    probe() {
      return active === 'good';
    },
  };
  const plans = [{ candidate: 'good' }, { candidate: 'failed' }];
  assert.equal((await evaluateTrials(plans, operations)).best, 'good');
  assert.equal(active, null);
  await assert.rejects(
    () =>
      evaluateTrials(plans, {
        ...operations,
        probe() {
          throw new Error('offline');
        },
      }),
    /offline/
  );
  assert.equal(active, null);
});

test('process sample omits command and parses cgroup, tick and wait evidence', () => {
  const id = 'a'.repeat(64);
  const stat = '12 (private ) marker) D ' + Array.from({ length: 19 }, (_, i) => i + 1).join(' ');
  assert.deepEqual(processSample(stat, '0::/system.slice/docker-' + id + '.scope', 'pipe_write'), { container: id, start: 19, ticks: 23, blockedOutput: true, uninterruptible: true });
  assert.equal(processSample('', '', ''), null);
});

test('public API runs the same smoke command and suppresses provider streams', async t => {
  const { home } = fixture(t);
  writeFileSync(join(home, 'docker'), '#!/bin/sh\necho private-marker >&2\necho private-marker\nexit 1\n', { mode: 0o700 });
  const child = runHiveManager(['deploy', 'smoke', 'github'], { env: { PATH: home + ':' + process.env.PATH }, stdio: 'pipe' });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', data => {
      output += data;
    });
  const [status] = await once(child, 'close');
  assert.equal(status, 1);
  assert.match(output, /Smoke probe failed/);
  assert.doesNotMatch(output, /private-marker/);
});

test('the agent audit sees only the nested mounts from the deploy plan', async t => {
  const { auditAgentConfig } = await import('../src/lib/agents/config/audit.mjs');
  const { home, run } = fixture(t);
  const root = join(home, '.claude', 'skills');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'host-entry'), 'private');
  const inspect = homeDir => auditAgentConfig({ tool: 'claude', homeDir }).repairable.some(entry => entry.name === 'host-entry');
  assert.equal(inspect(home), true);
  const preview = run('deploy', '--dry-run', '--setup', '--claude-auth', 'host', 'apply');
  assert.equal(preview.status, 0, preview.stderr);
  const view = join(home, 'container');
  mkdirSync(join(view, '.claude'), { recursive: true });
  // Model Docker's longest matching mount using the exact preview sources.
  const mounts = new Map([...preview.stdout.replaceAll('\\', '').matchAll(/source=([^,]+),target=\/home\/box\/([^ ]+)/g)].map(([, source, target]) => [target, source]));
  const source = mounts.get('.claude/skills') ?? join(mounts.get('.claude'), 'skills');
  mkdirSync(source, { recursive: true });
  symlinkSync(source, join(view, '.claude', 'skills'));
  assert.equal(inspect(view), false);
  assert.equal(readFileSync(join(root, 'host-entry'), 'utf8'), 'private');
});

test('macOS defaults share only supported roots and refuse remote endpoints', t => {
  const { home } = fixture(t);
  for (const tool of ['.claude', '.codex']) mkdirSync(join(home, tool));
  writeFileSync(join(home, '.claude.json'), '{}');
  const env = { HOME: home, PATH: home + ':' + process.env.PATH, OSTYPE: 'darwin22' };
  const run = (...args) => spawnSync('bash', [cli, 'deploy', '--local', ...args], { encoding: 'utf8', env });
  const preview = run('--dry-run', '--setup', '--auth-overlay', 'claude/custom', 'apply');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /overlay-claude-custom/);
  assert.match(preview.stdout, /overlay-codex-plugins/);
  assert.ok(preview.stdout.includes(home + '/.hive-mind/antigravity'));
  assert.notEqual(run('proxy', 'status').status, 0);
  assert.notEqual(run('--auth-overlay', 'claude/../bad', '--setup', '--dry-run', 'apply').status, 0);
  env.DOCKER_HOST = 'ssh://example';
  assert.notEqual(run('--dry-run', '--setup', 'apply').status, 0);
});

test('proxy trials require a confirmed probe result and restore after loss of the trial response', async () => {
  const calls = [];
  const operations = {
    compare: () => calls.push('compare'),
    trial: () => {
      calls.push('trial');
      throw new Error('lost');
    },
    rollback: () => calls.push('rollback'),
    probe: () => ({ ok: false }),
  };
  const plans = [{ candidate: 'candidate' }];
  await assert.rejects(evaluateTrials(plans, operations), /lost/);
  assert.deepEqual(calls, ['compare', 'trial', 'rollback', 'compare']);
  assert.equal((await evaluateTrials(plans, { ...operations, trial: () => {} })).best, null);
});

test('automatic rollback cannot change a different trial or an operator update', t => {
  const { home, run } = fixture(t);
  const journal = join(home, '.mtproxy-443.proxy.rollout');
  const dockerCall = join(home, 'called');
  writeFileSync(join(home, 'docker'), '#!/bin/sh\ntouch "$HOME/called"\nexit 1\n', { mode: 0o700 });
  const id = '1'.repeat(32);
  const args = ['deploy', '--state-dir', home, 'proxy', '--proxy-name', 'proxy'];
  const record = ['a'.repeat(64), 'true', 'b'.repeat(64), 'staged'];
  for (const entry of [
    ['update', ...record],
    ['trial', ...record],
    ['trial', ...record, '2'.repeat(32)],
  ]) {
    const body = entry.join('\n') + '\n';
    writeFileSync(journal, body);
    const result = run(...args, '--trial-id', id, 'rollback');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /trial identity changed/);
    assert.equal(existsSync(dockerCall), false);
    assert.equal(readFileSync(journal, 'utf8'), body);
  }
  for (const scoped of [false, true]) {
    rmSync(dockerCall, { force: true });
    writeFileSync(journal, ['trial', ...record, ...(scoped ? [id] : [])].join('\n') + '\n');
    const result = run(...args, ...(scoped ? ['--trial-id', id] : []), 'rollback');
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(dockerCall), true, result.stderr);
  }
});

test('host report ignores malformed counters and does not assign a recycled PID to a task', () => {
  const fields = Array.from({ length: 19 }, (_, i) => String(i + 1));
  const sample = (head, values) => processSample(head + values.join(' '), '', '');
  for (const invalid of ['1.5', '-1', '1e2', '9007199254740992', '']) {
    const broken = [...fields];
    broken[10] = invalid;
    assert.equal(sample('12 (fixture) S ', broken), null);
  }
  assert.equal(sample('12 fixture S ', fields), null);
  assert.equal(processSample('12 (fixture) S ' + fields.join(' '), '', '', 13), null);
});

test('legacy profiles reject damaged credentials without leaving partial output', t => {
  const { home, run } = fixture(t);
  const input = join(home, 'profile.in');
  const dir = join(home, 'legacy');
  for (const byte of [0xff, 0, 13]) {
    writeFileSync(input, Buffer.concat([Buffer.from('HIVE_TELEGRAM_BOT_CONFIGURATION: "\nTELEGRAM_BOT_TOKEN: marker'), Buffer.from([byte]), Buffer.from('value\nTELEGRAM_ALLOWED_CHATS: 1\n"\n')]));
    const result = run('import-lenv', input, dir, '--apply');
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /marker/);
    assert.equal(existsSync(dir), false);
  }
});
