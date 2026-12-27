#!/usr/bin/env node

/**
 * Decide whether the release job has anything to do (issue #2175).
 *
 * Emits GitHub Actions step outputs:
 *   has_changesets   - changeset files are pending, so a version bump is needed
 *   changeset_count  - number of pending changeset files
 *   should_release   - the job should proceed (bump and/or publish)
 *   skip_bump        - publish the current package.json version as-is, because
 *                      npm, the GitHub release, or the terminal Helm asset is
 *                      missing and there is nothing to bump
 *
 * The logic lives in src/lib/github/automation/check-release-needed.mjs so it can be
 * unit-tested (see tests/check-release-needed-2175.test.mjs). This file only
 * wires the real filesystem, npm and GitHub Actions output into it.
 *
 * Set HIVE_MIND_CI_VERBOSE=1 to trace every command and its exit code.
 */

import { appendFileSync } from 'node:fs';

import { countChangesets, decideRelease, emitDecision, githubReleaseExists, readPackageInfo } from '../src/lib/github/automation/check-release-needed.mjs';
import { isVersionPublished } from './publish-to-npm.mjs';
import { isVerbose, runCommand } from '../src/lib/ci/run-command.mjs';

const verbose = isVerbose();

function setOutput(key, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, `${key}=${value}\n`);
  }
  console.log(`Output: ${key}=${value}`);
}

const { version } = readPackageInfo();
const decision = await decideRelease({
  changesetCount: countChangesets(),
  version,
  isPublished: candidate => isVersionPublished((command, args) => runCommand(command, args, { verbose }), candidate),
  // Both image manifests and the Helm index are published before this asset.
  hasGithubRelease: candidate => githubReleaseExists({ runner: (command, args) => runCommand(command, args, { verbose }), repository: process.env.GITHUB_REPOSITORY, version: candidate, requiredAsset: `hive-mind-${candidate}.tgz` }),
});

emitDecision(decision, setOutput);
