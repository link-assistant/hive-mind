#!/usr/bin/env node
// Issue #2408: print the installed `$` version as Hive Mind's resume gate sees it.
import { getStartCommandVersion } from '../src/lib/cli/start-command-cli.mjs';
import { startCommandResumeKeepsResourceLimits } from '../src/lib/sessions/kill/resume.in-place.mjs';

const version = await getStartCommandVersion({ verbose: true });
console.log(`version=${version} resumeKeepsResourceLimits=${startCommandResumeKeepsResourceLimits(version)}`);
process.exit(0);
