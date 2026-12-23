#!/usr/bin/env node
/**
 * Regression test for issue #1879.
 *
 * In the Docker-in-Docker deployment, `--isolation docker` tasks run against a
 * nested daemon whose image store starts empty. If the requested image is not
 * present, Docker reports "Unable to find image ... locally" and pulls a fresh
 * multi-gigabyte copy on every first task, even though the host already has the
 * exact image.
 *
 * Reuse of a locally present image is achieved at two levels:
 *   1. Release Docker images bake HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG from
 *      HIVE_MIND_VERSION, so a parent started via :latest still launches child
 *      containers from the same immutable release tag. That exact tag lets a
 *      pre-seeded image match, while an unpinned :latest can drift from the host
 *      copy and force a re-pull even when an image with that name is present.
 *   2. start-command's NATIVE docker backend (issue #1914) runs `docker run`
 *      with Docker's default "missing" pull policy: it reuses a locally present
 *      image and only pulls when the image is absent. There is therefore no
 *      `--pull` plumbing in Hive Mind — reuse-if-present is inherent, so a host
 *      image seeded into the nested daemon (box passthrough) is reused rather
 *      than re-downloaded.
 *
 * @hive-mind-test-suite default
 * @see https://github.com/link-assistant/hive-mind/issues/1879
 * @see https://github.com/link-assistant/hive-mind/issues/1914
 */

import { buildDockerIsolationStartArgs, getDockerIsolationImage, resolveDockerIsolationImageTag } from '../src/lib/docker/isolation/index.mjs';
import { isDockerImageTag } from '../src/lib/cli/hive/mind-image.mjs';

let passed = 0;
let failed = 0;

function pass(label) {
  console.log(`  PASS: ${label}`);
  passed++;
}

function fail(label, expected, actual) {
  console.error(`  FAIL: ${label}`);
  if (expected !== undefined) console.error(`     expected: ${JSON.stringify(expected)}`);
  if (actual !== undefined) console.error(`     actual:   ${JSON.stringify(actual)}`);
  failed++;
}

function assertEqual(actual, expected, label) {
  if (actual === expected) pass(label);
  else fail(label, expected, actual);
}

function assertNotIncludes(haystack, needle, label) {
  if (!haystack.includes(needle)) pass(label);
  else fail(label, `string NOT containing ${needle}`, haystack);
}

const historyExists = target => ['/home/box/.claude/projects', '/home/box/.claude/sessions'].includes(target);

console.log('\n--- Image tag pinning ---');

assertEqual(resolveDockerIsolationImageTag({ env: {} }), 'latest', 'tag defaults to latest when unset');
assertEqual(resolveDockerIsolationImageTag({ env: { HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: '1.74.11' } }), '1.74.11', 'explicit tag wins');
assertEqual(resolveDockerIsolationImageTag({ env: { HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: '  1.74.11  ' } }), '1.74.11', 'tag is trimmed');

assertEqual(getDockerIsolationImage({ env: { HIVE_MIND_IMAGE_VARIANT: 'dind' } }), 'konard/hive-mind-dind:latest', 'dind image defaults to :latest (unchanged behavior)');
assertEqual(getDockerIsolationImage({ env: { HIVE_MIND_IMAGE_VARIANT: 'dind', HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: '1.74.11' } }), 'konard/hive-mind-dind:1.74.11', 'dind image pins to requested tag');
assertEqual(getDockerIsolationImage({ env: { HIVE_MIND_IMAGE_VARIANT: 'regular', HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: '1.74.11' } }), 'konard/hive-mind:1.74.11', 'regular image pins to requested tag');
assertEqual(getDockerIsolationImage({ env: { HIVE_MIND_DOCKER_ISOLATION_IMAGE: 'local/x:dev', HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: '1.74.11' } }), 'local/x:dev', 'full image override ignores tag pin');

// Issue #4144: hive-manager before the fix passed the full deployment reference
// in the tag variable. Prefixing it with a repository yields an invalid image.
const legacyManagerEnv = { HIVE_MIND_IMAGE_VARIANT: 'dind', HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: 'konard/hive-mind-dind:2.49.0' };
assertEqual(getDockerIsolationImage({ env: legacyManagerEnv }), 'konard/hive-mind-dind:2.49.0', 'a full reference in the tag variable is used as the reference (#4144)');
assertEqual(getDockerIsolationImage({ env: { HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: `team/hive@sha256:${'a'.repeat(64)}` } }), `team/hive@sha256:${'a'.repeat(64)}`, 'a digest reference in the tag variable is used as the reference (#4144)');
assertEqual(getDockerIsolationImage({ env: { HIVE_MIND_IMAGE_VARIANT: 'dind', HIVE_MIND_DOCKER_ISOLATION_IMAGE: '  team/hive-dind:2.49.0  ', HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: '2.49.0' } }), 'team/hive-dind:2.49.0', 'the full override hive-manager passes is trimmed (#4144)');
assertEqual(isDockerImageTag('2.49.0'), true, 'a release version is a tag');
assertEqual(isDockerImageTag('konard/hive-mind-dind:2.49.0'), false, 'a repository reference is not a tag');

console.log('\n--- Native invocation reuses a locally present image (no --pull) ---');

const valueAfter = (arr, flag) => arr[arr.indexOf(flag) + 1];
const baseEnv = { HIVE_MIND_IMAGE_VARIANT: 'dind' };

const argsDefault = await buildDockerIsolationStartArgs('solve', ['https://example/issues/1'], { sessionId: 's1', tool: 'claude', env: baseEnv, homeDir: '/home/box', existsSync: historyExists });
assertNotIncludes(argsDefault.join(' '), '--pull', 'no --pull flag is emitted (start-command reuses a local image, pulling only when missing)');
assertEqual(valueAfter(argsDefault, '--image'), 'konard/hive-mind-dind:latest', 'default dind image flows into the start-command --image flag');

const argsPinned = await buildDockerIsolationStartArgs('solve', ['x'], { sessionId: 's1', tool: 'claude', env: { ...baseEnv, HIVE_MIND_DOCKER_ISOLATION_IMAGE_TAG: '1.74.11' }, homeDir: '/home/box', existsSync: historyExists });
assertEqual(valueAfter(argsPinned, '--image'), 'konard/hive-mind-dind:1.74.11', 'pinned tag flows into --image so a pre-seeded host image is matched and reused');
assertNotIncludes(argsPinned.join(' '), '--pull', 'a pinned image still carries no --pull flag (reuse-if-present is inherent)');
// The image must appear exactly once, as the --image value — not duplicated as a
// positional argument the way a hand-rolled `docker run <image>` wrapper would.
assertEqual(argsPinned.filter(a => a === 'konard/hive-mind-dind:1.74.11').length, 1, 'the image reference appears exactly once (as the --image value)');

console.log(`\n${failed === 0 ? '✅' : '❌'} issue-1879 docker image reuse: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
