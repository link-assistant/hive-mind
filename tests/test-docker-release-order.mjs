#!/usr/bin/env node
// @hive-mind-test-suite default,pr-essential

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertApprovedPlaywrightRegistration } from '../src/lib/agents/mcp-baseline.mjs';
import { IMAGE_CHROMIUM, playwrightMcpOptions } from '../src/lib/playwright/mcp-options.mjs';

const root = process.cwd();

const read = file => fs.readFile(path.join(root, file), 'utf-8');

const dockerfiles = ['Dockerfile', 'Dockerfile.dind', 'coolify/Dockerfile'];

for (const file of dockerfiles) {
  const content = await read(file);

  assert.ok(content.includes('ARG HIVE_MIND_VERSION=latest'), `${file} should accept the exact published hive-mind version as a build arg`);
  assert.ok(content.includes('ENV HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG="${HIVE_MIND_VERSION}"'), `${file} should bake the published version as the default Docker isolation image tag`);
  assert.ok(content.includes('bun install --backend=copyfile -g "@link-assistant/hive-mind@${HIVE_MIND_VERSION}"'), `${file} should install the published hive-mind package version`);
  assert.ok(content.includes('test "$(hive --version)" = "${HIVE_MIND_VERSION}"'), `${file} should verify the installed hive-mind version when a release version is supplied`);
  assert.ok(content.includes('hive-manager configure-claude --settings-path /home/box/.claude/settings.json'), `${file} should apply the Claude configuration through hive-manager`);
  assert.ok(content.includes('hive-manager configure-claude --settings-path /home/box/.claude/settings.json --verify'), `${file} should verify the Docker baseline through hive-manager`);
  assert.ok(content.includes('ARG HIVE_MIND_INSTALL_SOURCE=false'), `${file} should support packing the PR branch`);
  assert.ok(content.includes('COPY --chmod=0755 src/hive-manager/cli.sh /usr/local/bin/hive-manager'), `${file} must ship the standalone manager even with a pinned npm version`);
  assert.ok(content.includes('command -v hive-manager >/dev/null &&'), `${file} must require the installed manager`);
  assert.ok(!content.includes('skipping baseline'), `${file} must not skip its baseline check`);
  assert.ok(!content.includes('/workspace/.hive-mind-bake'), `${file} should not copy repo source into a bake directory`);
  assert.ok(!content.includes('scripts/configure-claude-quiet-defaults.mjs'), `${file} should not invoke the old repo-local wrapper script`);
  assert.ok(!content.includes('src/lib/agents/claude/quiet-config.mjs'), `${file} should rely on the published package instead of copying source libs`);
  assert.doesNotMatch(content, /npm install -g[^\n]*--force\b/, `${file} should keep npm install protections enabled`);

  const runInstructions = content.split(/^RUN /m).slice(1);
  const nativeInstall = runInstructions.find(run => run.includes('BUN_INSTALL=/home/box/.hive-native bun install')) ?? '';
  assert.ok(nativeInstall.includes('PATH="$PATH:${HIVE_MIND_IMAGE_NATIVE_BIN}"'), `${file} should add the native bin directory to the Bun install command's PATH`);
  assert.doesNotMatch(content, /^ENV PATH[^\n]*HIVE_MIND_IMAGE_NATIVE_BIN/mu, `${file} should keep the native bin directory out of the stock runtime PATH`);
  // Issue #4357: the image and generated task defaults must use the same installed browser.
  const imageOptions = playwrightMcpOptions(true);
  assert.deepEqual(imageOptions.slice(-2), ['--executable-path', IMAGE_CHROMIUM]);
  assert.ok(content.includes(`ln -s "$chromium" ${IMAGE_CHROMIUM}`));
  for (const tool of ['claude', 'codex']) {
    const args = ['-y', '@playwright/mcp@latest', ...imageOptions];
    assertApprovedPlaywrightRegistration({ command: 'npx', args }, tool);
    const line = content.split('\n').find(row => row.includes(`${tool} mcp add playwright`));
    assert.ok(line?.includes(`-- npx ${args.join(' ')}`), `${file} must register the image Chromium for ${tool}`);
  }
  assert.ok(content.indexOf('node /tmp/verify-playwright-mcp.mjs') > content.indexOf('codex mcp add playwright'), `${file} must exercise browser_navigate after registration`);
  const cleanup = 'rm -rf -- "$HOME/.codex/tmp/arg0-linux"';
  const registration = runInstructions.find(run => run.includes('codex mcp add playwright')) ?? '';
  const validation = runInstructions.find(run => run.includes('codex mcp list 2>&1')) ?? '';
  assert.ok(registration.includes(`${cleanup} &&`) && registration.indexOf(cleanup) < registration.indexOf('codex mcp add playwright'), `${file} should remove inherited Codex scratch before MCP registration`);
  assert.ok(registration.lastIndexOf(cleanup) > registration.indexOf('codex mcp add playwright'), `${file} should remove registration scratch before the next image layer`);
  assert.ok(validation.indexOf(cleanup) > validation.indexOf('codex mcp list 2>&1'), `${file} should remove validation scratch before the next image layer`);
}

const releaseYml = await read('.github/workflows/release.yml');
const dockerPrStart = releaseYml.indexOf('  docker-pr-check:');
const coolifyStart = releaseYml.indexOf('  docker-coolify-check:', dockerPrStart);
assert.ok(dockerPrStart >= 0 && coolifyStart > dockerPrStart, 'the Docker PR contract must inspect exactly its named job');
const dockerPrSection = releaseYml.slice(dockerPrStart, coolifyStart);
assert.match(dockerPrSection, /^ {6}\(\(vars\.ENABLE_DOCKER_PR_BUILDS == 'true' &&\n {8}github\.event_name == 'pull_request' &&$/m, 'real PR Docker builds require an explicit repository opt-in (#4017)');
assert.ok(!/vars\.ENABLE_DOCKER_PR_BUILDS[^\n]*\n[^\n]*github\.ref == 'refs\/heads\/main'/.test(dockerPrSection), 'the PR opt-in must not gate the main publication verification');
assert.match(releaseYml, /needs\.docker-pr-check\.result == 'success' && github\.ref == 'refs\/heads\/main' && github\.event_name == 'push'/, 'npm release waits for the verified publication candidate');
assert.ok(dockerPrSection.includes('uses: ./.github/workflows/docker-image-check.yml'), 'Docker PR checks call the reusable image workflow');
const imageCheck = await read('.github/workflows/docker-image-check.yml');
assert.ok(imageCheck.includes('    timeout-minutes: 45'), 'the real build keeps its finite job budget');
assert.match(imageCheck, /variant: \$\{\{ fromJSON\(inputs\.coolify && '\["coolify"\]' \|\| '\["standard","dind"\]'\) \}\}/, 'standard and DinD each get a runner, while the separate Coolify call builds just Coolify');
assert.match(imageCheck, /^ {6}fail-fast: false$/m, 'both image checks must report their results independently');

// When explicitly enabled, docker-pr-check must (1) run the release-order contract test AND
// (2) actually build the Docker image using a packed copy of the PR branch
// and run the container verification script.
// The build and verification commands live in scripts/ rather than inline in the
// workflow, to keep release.yml under the 1500-line limit (issue #2082). The
// contract is unchanged, so this test follows the indirection instead of trusting
// the job name: it checks that docker-pr-check invokes each script AND that the
// script still does the thing the job is named for. Asserting only the `bash ...`
// line would pass against an empty script.
assert.ok(imageCheck.includes('node tests/test-docker-release-order.mjs'), 'docker-pr-check should run this static release-order contract test');
assert.ok(imageCheck.includes('IMAGE_VARIANT: ${{ matrix.variant }}'), 'the reusable workflow should pass its matrix variant to both scripts');
assert.match(imageCheck, /run: bash scripts\/docker-pr-build\.sh "\$IMAGE_VARIANT"\n/u, 'docker-pr-check should build the selected Docker image');
assert.ok(imageCheck.includes('bash scripts/docker-pr-verify-containers.sh "$IMAGE_VARIANT"'), 'docker-pr-check should verify the selected image on the runner that built it');

const dockerPrBuild = await read('scripts/docker-pr-build.sh');
assert.ok(dockerPrBuild.includes('docker build --progress=plain'), 'docker-pr-build.sh should build the Docker image on PRs');
assert.ok(dockerPrBuild.includes('set -euo pipefail'), 'docker-pr-build.sh should abort on the first failing command');

const dockerPrVerify = await read('scripts/docker-pr-verify-containers.sh');
assert.ok(dockerPrVerify.includes('bash /verify-docker-image.sh'), 'docker-pr-verify-containers.sh should run verify-docker-image.sh inside the built image');
assert.ok(dockerPrVerify.includes('set -euo pipefail'), 'docker-pr-verify-containers.sh should abort on the first failing command');

assert.ok(releaseYml.includes('docker-publish:\n    name: Docker Publish'), 'release workflow should keep the normal Docker publish job');
assert.ok(releaseYml.includes('needs: [release]'), 'docker-publish should depend on the npm release job');
assert.ok(releaseYml.includes('needs: [instant-release]'), 'instant Docker publish should depend on the instant npm release job');
assert.ok(releaseYml.includes('node scripts/wait-for-npm.mjs --release-version "${{ needs.release.outputs.published_version }}"'), 'release Docker job should wait for the published npm version');
assert.ok(releaseYml.includes('node scripts/wait-for-npm.mjs --release-version "${{ needs.instant-release.outputs.published_version }}"'), 'instant Docker job should wait for the published npm version');
assert.ok(!/Wait for NPM package availability[\s\S]{0,160}\n\s+if: matrix\.platform == 'linux\/amd64'/.test(releaseYml), 'every Docker matrix build should wait for npm availability');
assert.ok(releaseYml.includes('HIVE_MIND_VERSION=${{ needs.release.outputs.published_version }}'), 'release Docker build should pass the exact npm version into Docker');
assert.ok(releaseYml.includes('HIVE_MIND_VERSION=${{ needs.instant-release.outputs.published_version }}'), 'instant Docker build should pass the exact npm version into Docker');
assert.ok(!releaseYml.includes('pattern: digests-*'), 'normal Docker merge must not download DinD digest artifacts');
assert.ok(releaseYml.includes('name: hive-mind-digests-${{ matrix.platform =='), 'release Docker artifacts should use the normal image digest namespace');
assert.ok(releaseYml.includes('pattern: hive-mind-digests-*'), 'release Docker merge should download only normal image digests');
assert.ok(releaseYml.includes('name: hive-mind-instant-digests-${{ matrix.platform =='), 'instant Docker artifacts should use the normal image digest namespace');
assert.ok(releaseYml.includes('pattern: hive-mind-instant-digests-*'), 'instant Docker merge should download only normal image digests');
assert.ok(releaseYml.includes('name: hive-mind-dind-digests-${{ matrix.platform =='), 'release DinD artifacts should use a separate digest namespace');
assert.ok(releaseYml.includes('pattern: hive-mind-dind-digests-*'), 'release DinD merge should download only DinD digests');
assert.ok(releaseYml.includes('name: hive-mind-dind-instant-digests-${{ matrix.platform =='), 'instant DinD artifacts should use a separate digest namespace');
assert.ok(releaseYml.includes('pattern: hive-mind-dind-instant-digests-*'), 'instant DinD merge should download only DinD digests');

console.log('Docker release-order contract tests passed');
