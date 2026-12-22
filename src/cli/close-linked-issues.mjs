#!/usr/bin/env node

/**
 * `close-linked-issues` — close the issues merged pull requests intend to
 * close that are still open (issue #3356). See lib/github/issues/close-linked-issues.mjs.
 */

import { runCloseLinkedIssues } from '../lib/github/issues/close-linked-issues.mjs';
import { setupStdioLogInterceptor } from '../lib.mjs';

setupStdioLogInterceptor();

const exitCode = await runCloseLinkedIssues(process.argv.slice(2));
process.exit(exitCode);
