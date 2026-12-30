#!/usr/bin/env node
import { runStrict } from '../src/lib/ci/run-command.mjs';
import { ensureUseM } from '../src/lib/runtime/modules/use-m-bootstrap.mjs';

/**
 * Create a changeset file for manual releases
 * Usage: node scripts/create-manual-changeset.mjs --bump-type <major|minor|patch> [--description <description>]
 *
 * Uses link-foundation libraries:
 * - use-m: Dynamic package loading without package.json dependencies
 * - lino-arguments: Unified configuration from CLI args, env vars, and .lenv files
 */

import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { readChangeset } from './lib/changeset-file.mjs';
import { randomBytes } from 'crypto';

const PACKAGE_NAME = '@link-assistant/hive-mind';

// Load use-m dynamically
const use = await ensureUseM();

// Import link-foundation libraries
const { makeConfig } = await use('lino-arguments');

// Parse CLI arguments using lino-arguments
const config = makeConfig({
  yargs: ({ yargs, getenv }) =>
    yargs
      .option('bump-type', {
        type: 'string',
        default: getenv('BUMP_TYPE', ''),
        describe: 'Version bump type: major, minor, or patch',
        choices: ['major', 'minor', 'patch'],
      })
      .option('description', {
        type: 'string',
        default: getenv('DESCRIPTION', ''),
        describe: 'Description for the changeset',
      }),
});

try {
  const { bumpType, description: descriptionArg } = config;

  // Use provided description or default based on bump type
  const description = descriptionArg || `Manual ${bumpType} release`;

  if (!bumpType || !['major', 'minor', 'patch'].includes(bumpType)) {
    console.error('Usage: node scripts/create-manual-changeset.mjs --bump-type <major|minor|patch> [--description <description>]');
    process.exit(1);
  }

  // Generate a random changeset ID
  const changesetId = randomBytes(4).toString('hex');
  const changesetFile = `.changeset/manual-release-${changesetId}.md`;

  // Create the changeset file with single quotes to match Prettier config
  const content = `---
'${PACKAGE_NAME}': ${bumpType}
---

${description}
`;

  if (!lstatSync('.changeset').isDirectory()) throw new Error('Expected a changeset directory');
  writeFileSync(changesetFile, content, { encoding: 'utf8', flag: 'wx' });
  try {
    await runStrict('npx', ['prettier', '--write', changesetFile]);
    if (readChangeset(changesetFile).type !== bumpType) throw new Error('Formatted changeset has a different bump type');
  } catch (error) {
    unlinkSync(changesetFile);
    throw error;
  }
  console.log(`Created changeset: ${changesetFile}`);
  console.log('\nChangeset created and formatted successfully');
} catch (error) {
  console.error('Error creating changeset:', error.message);
  if (process.env.DEBUG) {
    console.error('Stack trace:', error.stack);
  }
  process.exit(1);
}
