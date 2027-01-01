/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);
const detector = fileURLToPath(new URL('../scripts/detect-code-changes.mjs', import.meta.url));

test('the real detector requires image checks for packaged runtime and gate updates', { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-image-selection-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = args => execute('git', args, { cwd: root, env, maxBuffer: 64 * 1024 });
  await git(['init', '--initial-branch=main']);
  await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'base']);
  const base = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  for (const [file, docker, otherOutputs = {}] of [
    ['src/lib/docker/isolation/index.mjs', true],
    ['src/pressure/monitor.mjs', true, { handover: true }],
    ['src/recovery/manager-resume.mjs', true, { handover: true }],
    ['src/host-metrics/network.mjs', true, { handover: true }],
    ['src/host-metrics.mjs', true, { handover: true }],
    ['src/codex-state/settlement.mjs', true, { handover: true }],
    ['src/codex-stock-skills-0.164.0.json', true],
    ['src/codex-stock-skills-0.172.0.json', true],
    ['package.json', true],
    ['package-lock.json', true],
    ['scripts/docker-pr-verify-mount-backing.mjs', true],
    ['scripts/verify-mounted-task-backing.mjs', true],
    ['scripts/verify-mounted-tool-data.mjs', true],
    ['scripts/verify-docker-image.sh', true],
    ['scripts/image-agentic-cli.sh', true],
    ['scripts/install-image-crate.sh', true],
    ['scripts/install-image-formal-ai-ocr.sh', true],
    ['scripts/install-image-ubuntu.sh', true],
    ['scripts/install-image-package.sh', true],
    ['scripts/install-image-opam.sh', true],
    ['scripts/install-image-ripgrep.mjs', true],
    ['scripts/verify-dind-exec-defaults.sh', true],
    ['experiments/issue-3785/probe-formal-ai-codex-auth.mjs', true],
    ['coolify/start.sh', true],
    ['Dockerfile', true],
    ['Dockerfile.e2e', true],
    ['Dockerfile.formal-ai', true],
    ['experiments/issue-4271/start-command-list.mjs', true, { workflow: true }],
    ['experiments/issue-4311-local-deploy.sh', true, { workflow: true }],
    ['experiments/issue-1193-sidecars.sh', false, { workflow: true }],
    ['experiments/issue-4289/start-command-terminal-evidence.mjs', false, { workflow: true }],
    ['experiments/issue-4452-start.mjs', false, { workflow: true }],
    ['experiments/issue-4461/start-compat.sh', false, { workflow: true }],
    ['docs/case-studies/issue-4461/decisions.json', false, { workflow: true }],
    ['docs/case-studies/issue-4461/dependency-sources.json', false, { workflow: true }],
    ['experiments/issue-4461/start-watchers.mjs', false, { workflow: true }],
    ['experiments/issue-4461/anygram/package-lock.json', false, { workflow: true }],
    ['experiments/issue-4461/dependency-sources.mjs', false, { workflow: true }],
    ['experiments/issue-4452-telegraf-replay.mjs', false, { workflow: true }],
    ['experiments/issue-4452-ssh.mjs', true, { workflow: true }],
    ['scripts/verify-controller-handover.sh', true, { workflow: true }],
    ['experiments/issue-4468-bridge.mjs', true, { workflow: true, handover: true }],
    ['experiments/issue-4468-settlement.mjs', true, { workflow: true, handover: true }],
    ['src/lib/auth/shared-auth-refresh-lock.mjs', true, { handover: true }],
    ['tests/helpers/issue-4468-certificates.mjs', true, { workflow: true, handover: true }],
    ['scripts/lib/ci-probes.mjs', true, { workflow: true }],
    // Issue #4029: helpers docker-pr-check mounts into the image under test.
    ['scripts/verify-capability-lifecycle.mjs', true],
    ['scripts/lib/capability-lifecycle-state.mjs', true],
    ['scripts/lib/capability-lifecycle-provider.mjs', true],
    ['scripts/lib/mounted-native-runtime.mjs', true],
    ['.github/workflows/upstream-agents.yml', false, { workflow: true }],
    ['scripts/test-docker-task-pause.sh', false, { code: true }],
    ['scripts/test-hive-dry-run-integration.sh', false, { code: true }],
    ['scripts/verify-log-file-contents.sh', false, { code: true }],
    ['scripts/test-rolling-tool-catalogue.sh', false, { code: true }],
    ['scripts/free-disk-space.mjs', false],
    ['scripts/nested/tool.cjs', false, { mjs: true, code: true }],
    ['scripts/check-mjs-syntax.sh', false, { workflow: true }],
    ['scripts/check-file-line-limits.sh', false, { workflow: true }],
    ['scripts/check-pipeline-status.sh', false, { workflow: true }],
    ['dev/log/sample.json', false, { code: false }],
    ['docs/case-studies/issue-3785/README.md', false],
    ['experiments/issue-3785/probe-mount-namespace.mjs', false],
    ['tests/unrelated-unit.test.mjs', false],
  ]) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), 'synthetic fixture');
    await git(['add', file]);
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'candidate']);
    const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    const { stdout } = await execute(process.execPath, [detector], { cwd: root, env: { ...env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_ACTION: 'opened', GITHUB_BASE_SHA: base, GITHUB_HEAD_SHA: head }, maxBuffer: 128 * 1024 });
    for (const [output, expected] of Object.entries({ docker, ...otherOutputs })) {
      assert.match(stdout, new RegExp(`^${output}=${expected}$`, 'mu'), file);
    }
    await git(['reset', '--hard', base]);
  }
});
