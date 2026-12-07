#!/usr/bin/env node

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_LINES = 1000;
const REQUIRED_SECTIONS = ['Quick Start', 'Architecture', 'Configuration'];

async function* markdownFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isFile() && entry.name.endsWith('.md')) {
      yield file;
    } else if (entry.isDirectory()) {
      yield* markdownFiles(file);
    }
  }
}

async function checkFileSizes() {
  const rootFiles = await readdir('.');
  const readmes = rootFiles.filter(file => /^README(?:\.[a-z]+)?\.md$/.test(file));
  let checked = 0;
  let errors = 0;

  async function check(file) {
    const content = await readFile(file, 'utf8');
    const lines = content.split('\n').length - Number(!content || content.endsWith('\n'));
    checked++;
    if (lines > MAX_LINES) {
      console.error(`${file} has ${lines} lines (max ${MAX_LINES}). Split it into linked documents.`);
      errors++;
    }
  }

  for (const file of readmes) await check(file);
  for await (const file of markdownFiles('docs')) await check(file);
  console.log(`Checked the length of ${checked} Markdown files.`);
  return errors;
}

async function checkReadmeStructure() {
  const content = await readFile('README.md', 'utf8');
  const missingSections = REQUIRED_SECTIONS.filter(section => !content.includes(section));
  for (const section of missingSections) console.error(`README.md needs a "${section}" section.`);
  return missingSections.length;
}

async function runTests() {
  const errors = (await checkFileSizes()) + (await checkReadmeStructure());
  if (errors) {
    process.exitCode = 1;
  } else {
    console.log('Documentation validation passed.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runTests();
}

export { runTests, checkFileSizes, checkReadmeStructure };
