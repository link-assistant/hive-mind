#!/usr/bin/env node
/** Fails when an open Dependabot pull request keeps newer updates from being proposed (issue #4055). */
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { ghList } from '../actions.mjs';
import { DEPENDABOT_LOGIN, findStuckDependabotPullRequests, formatStuckReport } from '../dependabot-health.mjs';

const repository = process.env.GITHUB_REPOSITORY;
const config = parse(readFileSync('.github/dependabot.yml', 'utf8'));
if (!Array.isArray(config?.updates) || !config.updates.length) throw new Error('Missing Dependabot updates configuration');
const pulls = await ghList(`repos/${repository}/pulls?state=open&per_page=100`);
if (process.env.DEPENDABOT_HEALTH_DEBUG === '1') console.log(`Scanned ${pulls.length} open pull requests across ${config.updates.length} configured update entries.`);
const stuck = findStuckDependabotPullRequests(pulls, {
  config,
  onRetired: number => console.log(`::notice::Dependabot #${number} belongs to a retired group. Review and close the obsolete pull request.`),
});
const own = pulls.filter(pull => pull.user?.login === DEPENDABOT_LOGIN).length;
console.log(`Dependabot health: ${own} open Dependabot pull request(s), ${stuck.length} stuck.`);
if (stuck.length) {
  console.error(formatStuckReport(stuck));
  for (const pull of stuck) console.log(`::error title=Stuck Dependabot pull request::#${pull.number} ${pull.reasons.join('; ')}`);
  process.exitCode = 1;
}
