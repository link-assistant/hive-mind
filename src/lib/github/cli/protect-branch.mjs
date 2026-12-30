#!/usr/bin/env node
import { protectBranch } from './repository-operations.mjs';
/**
 * Branch Protection Script
 *
 * Enables branch protection rules on the default branch of a GitHub repository
 * to require pull requests before merging.
 *
 * Usage:
 *   ../../../protect-branch.mjs <owner>/<repo>
 *   ../../../protect-branch.mjs <owner>/<repo> <branch-name>
 *
 * Examples:
 *   ../../../protect-branch.mjs konard/my-repo
 *   ../../../protect-branch.mjs konard/my-repo main
 */

// Parse command line arguments
const args = process.argv.slice(2);

if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log('Branch Protection Tool');
  console.log('Usage: ../../../protect-branch.mjs <owner>/<repo> [branch-name]');
  console.log('');
  console.log('Examples:');
  console.log('  ../../../protect-branch.mjs konard/my-repo');
  console.log('  ../../../protect-branch.mjs konard/my-repo main');
  process.exit(0);
}

try {
  const branch = await protectBranch(args[0], args[1]);
  console.log(`✅ Verified protection for ${args[0]} (${branch})`);
  console.log('Pull requests required. Force pushes and branch deletion disabled.');
} catch (error) {
  console.error('Failed to verify branch protection', error.message);
  console.error('Check admin permissions, plan and existing branch rules in repository settings.');
  process.exitCode = 1;
}
