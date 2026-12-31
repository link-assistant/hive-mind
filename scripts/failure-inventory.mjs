/** Inventory control flow without publishing literals, commands or source snippets. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ciProbes } from './lib/ci-probes.mjs';
import { parse, VisitorKeys } from 'espree';

const folder = 'docs/case-studies/issue-4461/';
const baseline = folder + 'failure-inventory.json';
const decisions = folder + 'decisions.json';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8388608 });
const read = file => readFileSync(file, 'utf8');
const markers = {
  workaround: /\b(?:workaround|backport|monkey.patch|hotfix|patch[-_]package|git apply|patch -p)\b/i,
  contract: /\b(?:uses:|FROM |ARG \w+_VERSION|npm (?:ci|install|pack|publish)|bun install|useWithRetry\(|import\(|pip install|cargo install|apt-get install)/,
  signal: /\b(?:error|warn(?:ing)?|fail(?:ed|ure)?|denied|abort(?:ed)?|timeout|retry|unavailable|fallback|rollback|rejected|ENOENT|EACCES|ENOSPC)\b/i,
  shell: /\|\|\s*(?:true|:)|\b(?:except|raise|exit|trap|catch|finally|continue-on-error)\b|2>\s*\/dev\/null/,
};
function* nodes(file, source, ignore) {
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: file.endsWith('.cjs') ? 'commonjs' : 'module', loc: true, allowHashBang: true });
  const stack = [tree];
  while (stack.length) {
    const node = stack.pop();
    if (ignore?.(node)) continue;
    yield node;
    for (const key of VisitorKeys[node.type] ?? []) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) if (item) stack.push(item);
      } else if (child) stack.push(child);
    }
  }
}
export function scan(file, source, report) {
  const entries = [];
  const add = (line, type, value) => {
    entries.push([type, value]);
    report?.({ file, line, type, digest: digest(value) });
  };
  if (file.endsWith('package-lock.json')) {
    const { packages } = JSON.parse(source);
    for (const [key, entry] of Object.entries(packages)) {
      const { version, resolved, integrity, hasInstallScript, optional, dependencies, optionalDependencies, peerDependencies, devDependencies } = entry;
      const type = key === '' ? 'direct' : hasInstallScript ? 'installer' : optional ? 'optional' : 'locked';
      add(null, type, [key, key ? version : null, resolved, integrity, dependencies, optionalDependencies, peerDependencies, devDependencies]);
    }
  } else if (file.endsWith('package.json')) {
    const { scripts, bin, dependencies, optionalDependencies, devDependencies, overrides } = JSON.parse(source);
    add(null, 'manifest', [scripts, bin, dependencies, optionalDependencies, devDependencies, overrides]);
  } else {
    const js = /\.[cm]?js$/.test(file);
    if (js) {
      for (const node of nodes(file, source)) {
        const record = kind => add(node.loc.start.line, kind, source.slice(node.start, node.end));
        if (node.type === 'CatchClause') record(node.body.body.length ? 'catch' : 'emptyCatch');
        if (node.type === 'ReturnStatement' && node.argument) record('returnedValue');
        if (node.type === 'ExpressionStatement' && ['CallExpression', 'AwaitExpression'].includes(node.expression.type)) record('discardedResult');
        if (node.type === 'CallExpression' && node.arguments.some(arg => ['FunctionExpression', 'ArrowFunctionExpression'].includes(arg.type))) record('callback');
        if (node.type === 'ThrowStatement') record('throw');
        if (node.type === 'AssignmentExpression' && node.left.object?.name === 'process' && (node.left.property?.name ?? node.left.property?.value) === 'exitCode') record('exitCode');
        if (node.type === 'ReturnStatement' && (!node.argument || /^(?:false|null|undefined|\[\s*\]|\{\s*\}|''|"")$/.test(source.slice(node.argument.start, node.argument.end)))) record('emptyReturn');
        if (node.type === 'LogicalExpression' && ['??', '||'].includes(node.operator)) record('fallback');
        if (node.type === 'UnaryExpression' && node.operator === 'void') record('detached');
        if (node.type === 'ImportExpression') record('dynamic');
        if (node.type === 'CallExpression') {
          const name = node.callee.property?.name ?? node.callee.property?.value ?? node.callee.name;
          if (['catch', 'finally', 'reject', 'allSettled', 'exit', 'warn', 'error', 'abort', 'kill'].includes(name)) record(name === 'catch' ? 'rejection' : name);
          if (name === 'then' && node.arguments.length > 1) record('rejection');
        }
      }
    }
    if (file.endsWith('.patch')) add(1, 'workaround', source);
    for (const [i, line] of source.split(/\r?\n/).entries()) {
      for (const [type, re] of Object.entries(markers)) {
        if (type === 'shell' && js) continue;
        if (re.test(line)) add(i + 1, type, line.trim());
      }
    }
  }
  // Forwarding a launch or writing a release output can fail even if this
  // file delegates all diagnostics. Keep the entry point under review.
  if (!entries.length) add(1, 'entry', source);
  const counts = {};
  for (const [kind] of entries) counts[kind] = (counts[kind] || 0) + 1;
  return [
    // Include the operation protected by a catch, not just its handler.
    // Package release numbers are intentionally excluded from the contract.
    digest(file.endsWith('package.json') || file.endsWith('package-lock.json') ? entries : source.replaceAll('\r\n', '\n')),
    ...Object.keys(counts)
      .sort()
      .map(key => key + '=' + counts[key]),
  ].join(' ');
}
const sources = ['src', 'scripts', 'coolify', 'helm', '.github', '.husky', 'eslint-rules', ...ciProbes, ':(top,glob)*', ':(glob)**/package-lock.json'];
const executable = /(?:\.(?:[cm]?js|[cm]?ts|py|sh|bash|ya?ml|patch|sudoers|tpl)|\.husky\/pre-commit|\/maintenance\/controller\.json|Dockerfile[^/]*|\/docker|package(?:-lock)?\.json)$/;

// The first inventory can itself arrive in a PR deleting executable paths.
// Examine the base blob for deletions, renames and edits dropping the last
// signal. Later reviews already have their original or prior fingerprint.
export function reviewBaseRemovals(base, actual, original, prior, run = git) {
  const expected = { ...original };
  const changed = run('diff', '--no-renames', '--diff-filter=MDT', '--name-only', '-z', base, '--', ...sources);
  for (const file of changed.split('\0')) {
    if (!executable.test(file) && !ciProbes.has(file)) continue;
    if (actual[file] || original[file] || prior[file]) continue;
    const summary = scan(file, run('show', base + ':' + file));
    if (summary) expected[file] = summary;
  }
  return expected;
}

export function inventory(report) {
  const paths = git('ls-files', '-z', '--', ...sources).split('\0');
  const result = {};
  for (const file of [...new Set(paths)].sort()) {
    if (!executable.test(file) && !ciProbes.has(file)) continue;
    const summary = scan(file, read(file), report);
    if (summary) result[file] = summary;
  }
  return result;
}
// Reject empty references and files containing only statically skipped tests.
// Runtime selection and assertions still need to be checked by the suite.
function disabledTest(node) {
  if (node.type !== 'CallExpression') return false;
  const callee = node.callee;
  if (!['test', 'it', 'describe', 'suite'].includes(callee.name ?? callee.object?.name)) return false;
  if (['skip', 'todo'].includes(callee.property?.name ?? callee.property?.value)) return true;
  return node.arguments.some(arg => arg.type === 'ObjectExpression' && arg.properties.some(prop => ['skip', 'todo'].includes(prop.key?.name ?? prop.key?.value) && prop.value?.value !== false));
}
function skippedCall(node) {
  return node?.type === 'CallExpression' && ['skip', 'todo'].includes(node.callee.property?.name ?? node.callee.property?.value);
}
export function hasTest(file, source) {
  if (!file.startsWith('tests/') || !file.endsWith('.mjs')) return Boolean(source.trim());
  for (const node of nodes(file, source, disabledTest)) {
    if (node.type !== 'CallExpression' || !['test', 'it'].includes(node.callee.name) || !node.arguments.length) continue;
    const callback = node.arguments.at(-1);
    if (['Identifier', 'MemberExpression', 'CallExpression'].includes(callback.type)) return true;
    if (!['ArrowFunctionExpression', 'FunctionExpression'].includes(callback.type)) continue;
    const body = callback.body;
    if (body.type !== 'BlockStatement') {
      if (!skippedCall(body) && body.type !== 'Literal') return true;
    } else if (body.body.length && !body.body.some(item => skippedCall(item.expression ?? item.argument))) return true;
  }
  return false;
}
function testFile(file) {
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() && hasTest(file, read(file));
}
export function check(actual, original, reviews, exists = testFile, prior = {}) {
  const problems = [];
  for (const file of new Set([...Object.keys(actual), ...Object.keys(original), ...Object.keys(prior), ...Object.keys(reviews)])) {
    const decision = reviews[file];
    const removed = !actual[file];
    // Post-baseline modules have no original entry. Keep their last reviewed
    // digest on removal, including on subsequent runs without a Git base.
    const entry = actual[file] ?? original[file] ?? prior[file]?.digest ?? (decision?.removed && decision.digest);
    if (!entry || typeof entry !== 'string') {
      problems.push(file + ' obsolete decision');
      continue;
    }
    if (removed !== (decision?.removed === true)) {
      problems.push(file + ' requires review of removal');
      continue;
    }
    if (decision?.digest !== entry.split(' ')[0]) {
      problems.push(file + ' requires review');
      continue;
    }
    if (!decision.reason?.trim() || !decision.test?.match(/^(?:tests|experiments)\/(?!.*\.\.)[^\s]+\.(?:mjs|py|sh)$/) || !exists(decision.test)) problems.push(file + ' missing rationale or test');
    if (!removed && entry.includes('workaround=') && !decision.localPolicy && (!decision.upstream?.match(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/) || !decision.affected || !decision.removeWhen)) problems.push(file + ' missing workaround record');
  }
  return problems;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const detail = process.argv.includes('--detail');
  const reviews = JSON.parse(read(decisions));
  const actual = inventory(detail ? item => console.log(JSON.stringify({ ...item, review: reviews[item.file]?.digest, regression: reviews[item.file]?.test })) : null);
  if (!detail && process.argv.includes('--snapshot')) console.log(JSON.stringify(actual, null, 2));
  else if (!detail) {
    let original = JSON.parse(read(baseline));
    let prior = {};
    const problems = [];
    const base = process.env.FAILURE_BASE;
    if (base && !/^0+$/.test(base)) {
      if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('Invalid failure inventory base');
      if (git('ls-tree', base, '--', decisions)) prior = JSON.parse(git('show', base + ':' + decisions));
      if (git('ls-tree', base, '--', baseline) && git('show', base + ':' + baseline) !== read(baseline)) problems.push('Keep the original triage inventory unchanged. Record reviewed changes in decisions.json.');
      original = reviewBaseRemovals(base, actual, original, prior);
    }
    problems.push(...check(actual, original, reviews, testFile, prior));
    if (problems.length) throw new Error(problems.join('\n'));
    const files = Object.keys(actual);
    const pending = files.filter(file => !reviews[file]).length;
    console.log(`Checked failure paths in ${files.length} files. ${files.length - pending} have review records and ${pending} still need individual review.`);
  }
}
