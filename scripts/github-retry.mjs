#!/usr/bin/env node
import { isMain, main } from '../src/lib/github/cli/github-retry.mjs';
export { runWithGitHubRetry } from '../src/lib/github/cli/github-retry.mjs';

if (isMain(import.meta.url)) await main();
