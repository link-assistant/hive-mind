#!/usr/bin/env node

// Ensures root README and maintained guide language variants are updated together.
// This guards against changing only one language copy of a translated document.

import { execFileSync } from 'child_process';
import { existsSync, readFileSync, readdirSync } from 'fs';
import path from 'path';

const LANGUAGES = ['en', 'zh', 'hi', 'ru'];
const LANGUAGE_SUFFIX = {
  en: '',
  zh: '.zh',
  hi: '.hi',
  ru: '.ru',
};
const GUIDE_DIRECTORIES = ['docs', 'docs/deployment'];

let testsPassed = 0;
let testsFailed = 0;

function runTest(name, fn) {
  process.stdout.write(`Testing ${name}... `);
  try {
    fn();
    console.log('✅ PASSED');
    testsPassed++;
  } catch (error) {
    console.log(`❌ FAILED: ${error.message}`);
    testsFailed++;
  }
}

function git(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

function refExists(ref) {
  return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== null;
}

function fetchRemoteRef(ref) {
  if (!ref) return false;
  git(['fetch', 'origin', `${ref}:refs/remotes/origin/${ref}`]);
  return refExists(`origin/${ref}`);
}

// The commit a refspec compares against: the merge base for `a...b`, `a` for `a..b`.
let comparisonBase = null;

function diffNameOnly(refspec) {
  const [left, right] = refspec.split(/\.{2,3}/);
  comparisonBase = refspec.includes('...') ? git(['merge-base', left, right]) : left;
  const output = git(['diff', '--name-only', refspec]);
  return output ? output.split('\n').filter(Boolean) : [];
}

// A formatter upgrade (for example prettier 3.10 measuring Devanagari width differently) can
// re-pad table cells and separator rows in one translation only. That changes no content, so it
// must not demand edits to the other languages. Whitespace is dropped and every dash run in a
// table separator row collapses to one dash; any other difference still counts as a change.
export function normalizeMarkdownLayout(text) {
  return String(text)
    .split('\n')
    .map(line => (/^\s*\|?(\s*:?-+:?\s*\|)*\s*:?-+:?\s*\|?\s*$/.test(line) ? line.replace(/-+/g, '-') : line))
    .join('\n')
    .replace(/\s+/g, '');
}

function isLayoutOnlyChange(filePath) {
  if (!comparisonBase || !existsSync(filePath)) return false;
  const before = git(['show', `${comparisonBase}:${filePath}`]);
  if (before === null) return false;
  return normalizeMarkdownLayout(before) === normalizeMarkdownLayout(readFileSync(filePath, 'utf8'));
}

// Issue #4221: README.md was edited on main through the web editor, so at the
// comparison base the English copy is already ahead of its translations. A
// change that brings the lagging siblings up to date must not demand another
// edit of the copy they catch up to. A sibling counts as ahead when its content
// at the base differs from its content at the newest commit that touched each
// changed sibling, i.e. it changed after they were last updated.
function contentAt(ref, filePath) {
  const text = git(['show', `${ref}:${filePath}`]);
  return text === null ? null : normalizeMarkdownLayout(text);
}

function isAheadAtBase(missingPath, changedPaths) {
  if (!comparisonBase) return false;
  const atBase = contentAt(comparisonBase, missingPath);
  if (atBase === null) return false;
  return changedPaths.every(changedPath => {
    const lastUpdate = git(['rev-list', '-1', comparisonBase, '--', changedPath]);
    if (!lastUpdate) return false;
    const atLastUpdate = contentAt(lastUpdate, missingPath);
    return atLastUpdate !== null && atLastUpdate !== atBase;
  });
}

function addWorkingTreeChanges(files) {
  const changed = new Set(files);
  for (const args of [
    ['diff', '--name-only'],
    ['diff', '--cached', '--name-only'],
  ]) {
    const output = git(args);
    if (!output) continue;
    for (const filePath of output.split('\n').filter(Boolean)) changed.add(filePath);
  }
  return [...changed];
}

function getChangedFilesFromGit() {
  if (process.env.DOCS_LANGUAGE_SYNC_CHANGED_FILES !== undefined) {
    return process.env.DOCS_LANGUAGE_SYNC_CHANGED_FILES.split(/\r?\n|,/)
      .map(file => file.trim())
      .filter(Boolean);
  }

  const eventName = process.env.GITHUB_EVENT_NAME || '';
  if (eventName === 'pull_request') {
    const baseSha = process.env.GITHUB_BASE_SHA;
    const headSha = process.env.GITHUB_HEAD_SHA || 'HEAD';
    if (baseSha && refExists(baseSha) && refExists(headSha)) return addWorkingTreeChanges(diffNameOnly(`${baseSha}...${headSha}`));

    const baseRef = process.env.GITHUB_BASE_REF;
    if (baseRef && (refExists(`origin/${baseRef}`) || fetchRemoteRef(baseRef))) return addWorkingTreeChanges(diffNameOnly(`origin/${baseRef}...HEAD`));
  }

  if (eventName === 'push') {
    const beforeSha = process.env.GITHUB_BEFORE_SHA;
    const afterSha = process.env.GITHUB_AFTER_SHA || process.env.GITHUB_SHA || 'HEAD';
    if (beforeSha && refExists(beforeSha) && refExists(afterSha)) return addWorkingTreeChanges(diffNameOnly(`${beforeSha}..${afterSha}`));
  }

  for (const baseRef of ['main', 'origin/main', 'master', 'origin/master']) {
    if (refExists(baseRef)) return addWorkingTreeChanges(diffNameOnly(`${baseRef}...HEAD`));
  }

  if (refExists('HEAD^')) return addWorkingTreeChanges(diffNameOnly('HEAD^..HEAD'));
  return null;
}

function parseLanguageDocPath(filePath) {
  if (filePath === 'README.md') return { key: 'README', directory: '.', baseName: 'README', language: 'en' };
  const rootReadme = filePath.match(/^README\.(zh|hi|ru)\.md$/);
  if (rootReadme) return { key: 'README', directory: '.', baseName: 'README', language: rootReadme[1] };

  const directory = path.posix.dirname(filePath);
  if (!GUIDE_DIRECTORIES.includes(directory)) return null;
  const docsFile = path.posix.basename(filePath).match(/^(.+?)(?:\.(zh|hi|ru))?\.md$/);
  if (!docsFile) return null;
  return {
    key: path.posix.join(directory, docsFile[1]),
    directory,
    baseName: docsFile[1],
    language: docsFile[2] || 'en',
  };
}

function buildExpectedPaths(group) {
  return LANGUAGES.map(language => {
    const filename = `${group.baseName}${LANGUAGE_SUFFIX[language]}.md`;
    return group.directory === '.' ? filename : path.posix.join(group.directory, filename);
  });
}

function discoverLanguageGroups() {
  const groups = new Map();
  const add = filePath => {
    const parsed = parseLanguageDocPath(filePath);
    if (parsed) groups.set(parsed.key, parsed);
  };

  for (const filePath of ['README.md', 'README.zh.md', 'README.hi.md', 'README.ru.md']) {
    if (existsSync(filePath)) add(filePath);
  }

  for (const directory of GUIDE_DIRECTORIES) {
    if (!existsSync(directory)) continue;
    for (const filename of readdirSync(directory)) {
      if (filename.endsWith('.md')) add(path.posix.join(directory, filename));
    }
  }

  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function checkAllLanguageSiblingsExist(groups) {
  const missing = [];
  for (const group of groups) {
    for (const filePath of buildExpectedPaths(group)) {
      if (!existsSync(filePath)) missing.push(filePath);
    }
  }

  if (missing.length > 0) throw new Error(`Missing language sibling docs:\n${missing.map(file => `  ${file}`).join('\n')}`);
}

function checkChangedLanguageGroups(groups) {
  const changedFiles = getChangedFilesFromGit();
  if (changedFiles === null) {
    console.log('\n  Could not determine changed files from git; skipping changed-file parity check.');
    return;
  }

  const layoutOnly = changedFiles.filter(filePath => parseLanguageDocPath(filePath) && isLayoutOnlyChange(filePath));
  if (layoutOnly.length > 0) console.log(`\n  Layout-only (formatter) changes need no sibling update: ${layoutOnly.join(', ')}`);
  const changedSet = new Set(changedFiles.filter(filePath => !layoutOnly.includes(filePath)));
  const partialGroups = [];
  for (const group of groups) {
    const expected = buildExpectedPaths(group);
    const changed = expected.filter(filePath => changedSet.has(filePath));
    if (changed.length === 0 || changed.length === expected.length) continue;
    const unchanged = expected.filter(filePath => !changedSet.has(filePath));
    const ahead = unchanged.filter(filePath => isAheadAtBase(filePath, changed));
    if (ahead.length > 0) console.log(`\n  ${changed.join(', ')} catch up with ${ahead.join(', ')}, which changed at the base after them`);
    const missing = unchanged.filter(filePath => !ahead.includes(filePath));
    if (missing.length > 0) partialGroups.push({ group, changed, missing });
  }

  if (partialGroups.length === 0) return;

  throw new Error(partialGroups.map(({ group, changed, missing }) => `${group.key} changed only ${changed.join(', ')}; also update ${missing.join(', ')}`).join('\n'));
}

console.log('Testing documentation language synchronization...\n');

const groups = discoverLanguageGroups();

runTest('root README and maintained guides have all language siblings', () => {
  checkAllLanguageSiblingsExist(groups);
});

runTest('table re-padding is layout-only, but a changed cell or row is not', () => {
  const before = '| स्थान | कहाँ |\n| --- | --- |\n| **रन लॉग** | `--log-dir` |\n';
  const repadded = '| स्थान  | कहाँ        |\n| ------ | ----------- |\n| **रन लॉग** | `--log-dir`  |\n';
  if (normalizeMarkdownLayout(before) !== normalizeMarkdownLayout(repadded)) throw new Error('re-padding was treated as a content change');
  for (const changed of [before.replace('--log-dir', '--log-file'), `${before}| new | row |\n`, before.replace('| --- | --- |', '| --- | :-: |'), before.replace('**रन लॉग**', '- रन लॉग')]) {
    if (normalizeMarkdownLayout(before) === normalizeMarkdownLayout(changed)) throw new Error(`content change was treated as layout: ${JSON.stringify(changed)}`);
  }
});

runTest('changed language docs update every sibling in the same PR', () => {
  checkChangedLanguageGroups(groups);
});

console.log(`\n=== Test Summary ===`);
console.log(`Total: ${testsPassed + testsFailed} | ✅ Passed: ${testsPassed} | ❌ Failed: ${testsFailed}`);

if (testsFailed > 0) process.exit(1);
console.log('\n🎉 Documentation language sync checks passed!');
