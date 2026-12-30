/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LOCKS } from 'package-manager-detector/constants';
import { LOCKFILE_AGENTS } from '../scripts/lib/check-package-manager.mjs';
import { checkSourceLayout } from '../scripts/check-source-layout.mjs';

const execute = promisify(execFile);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hive-ci-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('preinstall lockfile probes match the installed detector including priority', () => {
  assert.deepEqual(Object.entries(LOCKFILE_AGENTS), Object.entries(LOCKS));
});

test('the release guard catches linked inputs and cannot publish annotations from the manifest', async t => {
  const root = await fixture(t);
  const check = () => execute(process.execPath, ['scripts/check-package-manager.mjs', root]);
  const manifest = join(root, 'package.json');
  const lock = join(root, 'package-lock.json');
  await writeFile(manifest, JSON.stringify({ packageManager: 'npm@11' }));
  await writeFile(lock, '{}');
  await check();
  await symlink(lock, join(root, 'bun.lock'));
  await assert.rejects(check(), /regular file/u);
  await rm(join(root, 'bun.lock'));
  await writeFile(manifest, JSON.stringify({ packageManager: 'npm\n::warning::injected' }));
  await assert.rejects(check(), e => e.code === 1 && ![e.stdout, e.stderr].join('').includes('injected'));
  await writeFile(manifest, '{"secret-canary":');
  await assert.rejects(check(), e => e.code === 1 && !e.stderr.includes('secret-canary'));
  await rm(manifest);
  await symlink(lock, manifest);
  await assert.rejects(check(), /regular file/u);
});

test('CI refuses partial tracked lists, failed git and nonfinite line limits', async t => {
  const root = await fixture(t);
  const git = join(root, 'git');
  const check = (...args) => execute(process.execPath, [resolve('scripts/check-tracked-files.mjs'), ...args], { cwd: root, env: { PATH: root } });
  await writeFile(join(root, 'a.mjs'), '');
  await writeFile(git, "#!/bin/sh\nprintf 'a.mjs'\n", { mode: 0o700 });
  await assert.rejects(check('syntax'), /incomplete/iu);
  await writeFile(git, "#!/bin/sh\nprintf 'a.mjs\\000'\nexit 1\n");
  await assert.rejects(check('syntax'));
  await writeFile(git, "#!/bin/sh\nprintf 'a.mjs\\000'\n");
  assert.match((await check('syntax')).stdout, /Checked 1 tracked/u);
  await assert.rejects(check('lines', '1', 'Infinity'), /Expected syntax/u);
});

test('layout rejects a linked subtree instead of counting it as one source file', async t => {
  const root = await fixture(t);
  await symlink(root, join(root, 'linked'), 'dir');
  const errors = [];
  assert.equal(checkSourceLayout(root, { error: message => errors.push(message) }), false);
  assert.match(errors[0], /linked/u);
});

test('browser probe verifies navigation and close, keeping private protocol diagnostics out of CI', { timeout: 15000 }, async t => {
  const root = await fixture(t);
  const server = join(root, 'server.cjs');
  await writeFile(
    join(root, 'codex'),
    `#!${process.execPath}
console.log(JSON.stringify({enabled:true,transport:{type:'stdio',command:process.execPath,args:[${JSON.stringify(server)}]}}))
`,
    { mode: 0o700 }
  );
  await writeFile(
    server,
    `
const input = require('node:readline').createInterface({input: process.stdin});
const mode=process.env.MODE;
input.on('line',async line=>{
  const {id,method,params}=JSON.parse(line);
  if(!id)return;
  let result={protocolVersion:'2025-06-18',capabilities:{tools:{}}};
  if(method==='tools/call'){
    if(params.name==='browser_navigate'){
      if(mode!=='stale')await (await fetch(params.arguments.url)).text();
      result={content:[{type:'text',text:'Hive Mind browser check'}]};
    } else {
      result={content:[]};
      if(mode==='error')result={isError:true,content:[{text:'private-canary'}]};
      if(mode==='malformed')result={};
      if(mode==='exit')process.exitCode=9;
    }
  }
  console.log(JSON.stringify({jsonrpc:'2.0',method:'notifications/progress'}));
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});
`
  );
  const check = mode => execute(process.execPath, ['scripts/verify-playwright-mcp.mjs'], { env: { PATH: root, MODE: mode } });
  assert.match((await check('ok')).stdout, /browser_close passed/u);
  for (const mode of ['stale', 'malformed', 'error', 'exit']) await assert.rejects(check(mode), error => error.code === 1 && !error.stderr.includes('private-canary') && !error.stdout.includes('passed'), mode);
});

test('CodeQL requires successful invocation evidence for every report and rejects linked reports', async t => {
  const { checkCodeqlResults } = await import('../scripts/check-codeql-results.mjs');
  const root = await fixture(t);
  const file = join(root, 'source.sarif');
  const run = { tool: { driver: { name: 'CodeQL' } }, results: [] };
  const check = () => checkCodeqlResults(root, () => {});
  for (const invocations of [undefined, [], [{ executionSuccessful: true, exitCode: 1 }]]) {
    await writeFile(file, JSON.stringify({ version: '2.1.0', runs: [{ ...run, invocations }] }));
    assert.throws(check, /rejected/u);
  }
  await writeFile(file, JSON.stringify({ version: '2.1.0', runs: [{ ...run, invocations: [{ executionSuccessful: true, exitCode: 0 }] }] }));
  assert.equal(check(), 1);
  await symlink(file, join(root, 'other.sarif'));
  assert.throws(check, /regular/u);
});

test('npm audit checks the process status and refuses inconsistent severity evidence', async t => {
  const root = await fixture(t);
  const file = join(root, 'audit.json');
  const check = code => execute(process.execPath, ['scripts/check-npm-audit.mjs', file], { env: { NPM_AUDIT_STATUS: String(code) } });
  await writeFile(file, JSON.stringify({ vulnerabilities: {} }));
  await check(0);
  for (const code of [1, 2, 137]) await assert.rejects(check(code));
  await writeFile(file, JSON.stringify({ vulnerabilities: {}, metadata: { vulnerabilities: { high: 1, critical: 0 } } }));
  await assert.rejects(check(0));
  await writeFile(file, JSON.stringify({ vulnerabilities: { pkg: { severity: 'high', via: [{ source: 1, severity: 'low', name: 'pkg', range: '*', title: 'example' }] } } }));
  await assert.rejects(check(1));
});

test('pipeline cancellation requires the exact remote ref and a successful lookup', async t => {
  const root = await fixture(t);
  const git = join(root, 'git');
  const head = 'a'.repeat(40);
  const moved = 'b'.repeat(40);
  const ref = 'refs/pull/1/head';
  const check = () => execute('bash', ['scripts/check-pipeline-status.sh'], { env: { PATH: root + ':' + process.env.PATH, NEEDS_JSON: JSON.stringify({ test: { result: 'cancelled' } }), RUN_SHA: head, HEAD_REF: ref, ALLOW_COMMIT_SUPERSESSION: 'true' } });
  for (const [id, branch, status] of [
    [moved, ref, 1],
    [moved, ref + '-other', 0],
    ['bogus', ref, 0],
    [head, ref, 0],
    [moved, ref, 0],
  ]) {
    await writeFile(git, `#!/bin/sh\nprintf '%s\\t%s\\n' '${id}' '${branch}'\nexit ${status}\n`, { mode: 0o700 });
    if (id === moved && branch === ref && status === 0) assert.match((await check()).stdout, /superseded this run/u);
    else await assert.rejects(check());
  }
});

test('security workflow enforces both audit exits and runs the detector against the triggering head', async () => {
  const { readFile } = await import('node:fs/promises');
  const security = await readFile('.github/workflows/security.yml', 'utf8');
  assert.equal(security.match(/NPM_AUDIT_STATUS=\$audit_status node scripts\/check-npm-audit\.mjs/gu)?.length, 2);
  assert.equal(security.match(/npm audit --package-lock-only .* \|\| audit_status=\$\?/gu)?.length, 2);
  assert.match(security, /detect-pr codeql npm-audit dependency-review/u);
  assert.match(security, /node scripts\/check-codeql-results.mjs codeql-results/u);
  const workflow = await readFile('.github/workflows/check-pr-update.yml', 'utf8');
  assert.match(workflow, /GITHUB_HEAD_SHA: \$\{\{ github.event.pull_request.head.sha \}\}/u);
  assert.match(workflow, /GITHUB_BASE_SHA: \$\{\{ github.event.pull_request.base.sha \}\}/u);
  assert.match(workflow, /CI_CALLER_WORKFLOW_REF: \$\{\{ inputs.caller-workflow-ref \}\}/u);
  assert.match(workflow, /run: node scripts\/detect-code-changes.mjs/u);
});

test('the merge check verifies the branch just fetched when tracking refs are stale', { timeout: 15000 }, async t => {
  const root = await fixture(t);
  const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT']) delete env[key];
  const git = async (cwd, ...args) => (await execute('git', args, { cwd, env })).stdout.trim();
  await git(root, 'init', '--initial-branch=main', 'base');
  const base = join(root, 'base'),
    preview = join(root, 'preview');
  await git(base, 'commit', '--allow-empty', '-m', 'initial');
  await git(root, 'clone', '-q', base, preview);
  await git(preview, 'config', '--unset-all', 'remote.origin.fetch');
  await git(base, 'commit', '--allow-empty', '-m', 'latest');
  const run = BASE_REF => execute('bash', [resolve('scripts/simulate-fresh-merge.sh')], { cwd: preview, env: { ...env, BASE_REF } });
  await run('main');
  assert.equal(await git(preview, 'rev-parse', 'HEAD'), await git(base, 'rev-parse', 'HEAD'));
  assert.match((await run('main')).stdout, /up-to-date/u);
  await assert.rejects(run('main:refs/heads/unintended'));
  await assert.rejects(run('main~1'));
});

test('dependency checks reject empty, partial and error-shaped npm outdated output before probing registries', { timeout: 15000 }, async t => {
  const root = await fixture(t);
  const script = resolve('scripts/check-dependency-freshness.mjs');
  await writeFile(join(root, 'npm'), '#!/bin/sh\nprintf "%s" "$REPLY"\nexit "$CODE"\n', { mode: 0o755 });
  for (const [REPLY, CODE] of [
    ['', '0'],
    ['{}', '1'],
    ['[]', '0'],
    ['{"error":{"code":"E403","detail":"private-detail"}}', '0'],
    ['{"a":{}}', '1'],
    ['{"a":{"latest":3}}', '0'],
    ['{"a":', '0'],
  ]) {
    await assert.rejects(execute(process.execPath, [script], { cwd: root, env: { ...process.env, REPLY, CODE, PATH: root } }), error => {
      assert.match(error.stderr, /Invalid npm outdated response/u);
      assert.doesNotMatch(error.stderr, /private-detail/u);
      return true;
    });
  }
});

test('Docker manifest publication requires both platform digests and matching published images for every tag', { timeout: 15000 }, async t => {
  const root = await fixture(t);
  const folder = join(root, 'digests');
  const { mkdir, readFile } = await import('node:fs/promises');
  await mkdir(folder);
  const digests = ['a'.repeat(64), 'b'.repeat(64)];
  const metadata = { tags: ['owner/image:1.0.0', 'owner/image:latest'] };
  await writeFile(
    join(root, 'docker'),
    `#!/bin/sh
echo "$*" >> "$LOG"
if [ "$3" = "inspect" ]; then
  case "$*" in
    *--format*) printf '%s' "$PLATFORM" ;;
    *latest*) printf '%s' "$LATEST" ;;
    *sha256:aaaa*) printf '%s' "$AMD" ;;
    *sha256:bbbb*) printf '%s' "$ARM" ;;
    *) printf '%s' "$BOTH" ;;
  esac
fi
`,
    { mode: 0o755 }
  );
  const platforms = digests.map((id, i) => ({ digest: 'sha256:' + id, platform: { os: 'linux', architecture: i ? 'arm64' : 'amd64' } }));
  const index = (...manifests) => JSON.stringify({ schemaVersion: 2, manifests });
  const env = { ...process.env, PATH: root + ':' + process.env.PATH, IMAGE_NAME: 'owner/image', DIGESTS_DIR: folder, DRY_RUN: 'false', LOG: join(root, 'calls'), AMD: index(platforms[0]), ARM: index(platforms[1]), BOTH: index(...platforms), LATEST: index(...platforms), DOCKER_METADATA_OUTPUT_JSON: JSON.stringify(metadata) };
  const run = changes => execute('bash', ['scripts/create-manifest-list.sh'], { env: { ...env, ...changes } });
  await writeFile(join(folder, digests[0]), '');
  await assert.rejects(run());
  await writeFile(join(folder, digests[1]), '');
  for (const tags of ['single', ['other/image:1'], ['owner/image:1\nother/image:2'], ['owner/image:1', null]]) await assert.rejects(run({ DOCKER_METADATA_OUTPUT_JSON: JSON.stringify({ tags }) }));
  await assert.rejects(run({ ARM: env.AMD }));
  assert.doesNotMatch(await readFile(env.LOG, 'utf8'), /imagetools create/u);
  for (const LATEST of ['', env.AMD, index({ ...platforms[0], digest: 'sha256:' + 'c'.repeat(64) }, platforms[1])]) await assert.rejects(run({ LATEST }));
  const attestation = { annotations: { 'vnd.docker.reference.type': 'attestation-manifest' }, platform: { os: 'unknown', architecture: 'unknown' } };
  await run({ AMD: index(platforms[0], attestation), BOTH: index(...platforms, attestation) });
  await run({ AMD: JSON.stringify({ schemaVersion: 2, config: { digest: 'sha256:' + digests[1] } }), PLATFORM: JSON.stringify(platforms[0].platform) });
});

test('the CI source profile cannot inherit a substitute runner or enable integration effects', async t => {
  const { runSourceTestSuite } = await import('../scripts/source-test-profile.mjs');
  const root = await fixture(t);
  const env = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: join(root, 'event'), GITHUB_OUTPUT: join(root, 'out'), GITHUB_ENV: join(root, 'env'), HIVE_MIND_TEST_NODE: '/bin/true', HIVE_MIND_RUN_INTEGRATION: '1' };
  await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify({ repository: { default_branch: 'main' } }));
  assert.equal(
    runSourceTestSuite(env, (cmd, args, { env: child }) => {
      assert.equal(child.HIVE_MIND_TEST_NODE, undefined);
      assert.equal(child.HIVE_MIND_RUN_INTEGRATION, undefined);
      return { status: 0 };
    }),
    0
  );
});

test('runner honors inline and consecutive suite declarations and refuses missing arguments', async t => {
  const cwd = await fixture(t);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(cwd, 'tests'));
  const run = (...args) => execute(process.execPath, [resolve('scripts/run-tests.mjs'), '--list', ...args], { cwd });
  const marker = '@hive-mind-test-suite ';
  await writeFile(join(cwd, 'tests', 'one.mjs'), '/** ' + marker + 'default,extra */');
  await writeFile(join(cwd, 'tests', 'two.mjs'), '// ' + marker + 'other\n// ' + marker + 'extra\n');
  await writeFile(join(cwd, 'tests', 'three.mjs'), '/** ' + marker + 'other */');
  assert.equal((await run()).stdout, 'tests/one.mjs\n');
  assert.equal((await run('--suite', 'extra')).stdout, 'tests/one.mjs\ntests/two.mjs\n');
  for (const flag of ['--suite', '--suite=', '--node-bin', '--node-bin=']) await assert.rejects(run(flag));
});

test('memory refusal returns the complete JSON outcome before exiting', async () => {
  await assert.rejects(execute(process.execPath, ['src/memory-check.mjs', '--min-memory', '1', '--min-disk-space', '999999999', '--json', '--exit-on-failure']), error => {
    assert.equal(error.code, 1);
    const report = JSON.parse(error.stdout);
    assert.equal(report.success, false);
    assert.equal(report.disk.success, false);
    assert.equal(report.disk.required, 999999999);
    assert.equal(typeof report.ram.success, 'boolean');
    return true;
  });
});

test('CI rejects a failed log capture even after the expected terminal error', async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, 'timeout'), '#!/bin/sh\necho "Not a GitHub URL solve-123Z.log"\nexit 1\n', { mode: 0o755 });
  await writeFile(join(cwd, 'solve-123Z.log'), 'solve v1\nRaw command executed: solve\n');
  await writeFile(join(cwd, 'tee'), '#!/bin/sh\ncat > "$1"\nexit 1\n', { mode: 0o755 });
  await assert.rejects(execute('bash', [resolve('scripts/verify-log-file-contents.sh')], { cwd, env: { ...process.env, PATH: cwd + ':' + process.env.PATH } }), /log capture failed/);
});

test('a silent zero cannot prove Telegram dry-run configuration or a global link', async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ bin: { hive: 'hive.mjs' } }));
  for (const command of ['timeout', 'npm', 'orchestrator']) await writeFile(join(cwd, command), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, PATH: cwd + ':' + process.env.PATH };
  for (const script of ['test-telegram-bot-execution', 'test-global-commands']) {
    await assert.rejects(execute('bash', [resolve('scripts/' + script + '.sh')], { cwd, env }), error => error.code === 1);
  }
});

test('auto-fork compatibility isolates Screen even if installed next to Node', async t => {
  const cwd = await fixture(t);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(cwd, 'scripts'));
  const stub = (file, body) => writeFile(join(cwd, file), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  await stub('timeout', 'echo auto-fork');
  await stub('scripts/test-hive-dry-run-integration.sh', 'echo "Auto-Fork: ENABLED" > hive_dry_run.log');
  await stub('screen', 'exit 0');
  await stub('node', 'if command -v screen; then exit 0; fi\necho "GNU Screen is not installed"\nexit 1');
  const env = { ...process.env, NODE_BIN: join(cwd, 'node'), PATH: cwd + ':' + process.env.PATH };
  const { stdout } = await execute('bash', [resolve('scripts/test-auto-fork-option.sh')], { cwd, env });
  assert.match(stdout, /All --auto-fork option tests passed/);
});

test('rolling runtime admission rejects ambiguous or floating versions before installation', async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, 'node'), '#!/bin/sh\nexit 23\n', { mode: 0o755 });
  const env = { ...process.env, PATH: cwd + ':' + process.env.PATH };
  for (const version of ['latest', '1.2.3\nARG CODEX_CLI_VERSION=1.2.4', '1.2.3']) {
    await writeFile(join(cwd, 'Dockerfile'), 'ARG CLAUDE_CODE_VERSION=2.1.0\nARG CODEX_CLI_VERSION=' + version + '\n');
    await assert.rejects(execute('bash', [resolve('scripts/test-rolling-tool-catalogue.sh')], { cwd, env }), error => error.code === (version === '1.2.3' ? 23 : 1));
  }
});

test('hive dry-run requires discovery evidence on a clean exit', async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(join(cwd, 'timeout'), '#!/bin/sh\necho "$RESULT"\nexit "$STATUS"\n', { mode: 0o755 });
  const marker = 'Dry-run mode: Skipping actual issue fetching';
  const run = (RESULT, STATUS = '0') => execute('bash', [resolve('scripts/test-hive-dry-run-integration.sh')], { cwd, env: { ...process.env, PATH: cwd + ':' + process.env.PATH, RESULT, STATUS } });
  await assert.rejects(run(''));
  await assert.rejects(run(marker, '1'));
  await assert.rejects(run(marker + '\nGlobal agent configuration is not minimal'));
  assert.match((await run(marker)).stdout, /PASS: hive completed/);
});
