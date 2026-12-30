#!/usr/bin/env node
/** Inspect tracked sources, including indirect jobs and experimental tools. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, lstat, readlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const reviewed = JSON.parse(await readFile(new URL('../docs/case-studies/issue-4461/installation-review.json', import.meta.url), 'utf8'));

const paths = /(?:^|\/)(?:(?:assemble|install|publish|build|apply|verify)[-_](?:custom|native)[-_](?:codex|gemini|qwen)(?![-_]command)|custom-codex-build|update-native-digests|installed-admission-replay|fake-registry-variant-install)|^src\/native-(?:codex|gemini)\//iu;
const operations = [/\b(?:HIVE_MIND_BUILD_CUSTOM_CODEX|build_custom_codex|installNative(?:Gemini|Codex)|patch-package|patchedDependencies)\b/iu, /(?:git\s+clone|curl|wget)[^\n]*github\.com\/(?:openai\/codex|google-gemini\/gemini-cli|qwenlm\/qwen-code)(?:\.git|\/archive|\s|$)/imu, /(?:cargo (?:build|install)|npm run build|go build|git apply|patch -p|sed -i|writeFile(?:Sync)?\(|write_text\(|write_bytes\()[^\n]{0,240}(?:codex-rs|node_modules\/(?:@openai\/codex|@google\/gemini-cli|@qwen-code\/qwen-code|@anthropic-ai\/claude-code)|\/bundle\/gemini\.js|\/bin\/agy\b)/iu, /(?:codex-rs|@google\/gemini-cli|@qwen-code\/qwen-code)[^\n]{0,180}(?:cargo build|git apply|apply_(?:reads|coordination)|make .*patch)/iu, /^(?:diff --git|\+\+\+ |--- ).*(?:codex-rs\/|bundle\/gemini\.js|chunks\/chunk-.*\.js)/imu];
// Optional binary aliases use the vendor package with a platform suffix.
// Other substitutions need an explicit review before installation.
const agentPackages = new Set(['@openai/codex', '@openai/codex-linux-x64', '@google/gemini-cli', '@qwen-code/qwen-code', '@anthropic-ai/claude-code', 'opencode-ai', 'agent-commander']);

const reviewedAliases = new Set(
  Object.values(reviewed)
    .map(item => item.alias)
    .filter(Boolean)
);

export function inspectLock(lock) {
  if (!lock.packages?.['']) throw new Error('Missing npm lock packages');
  const violations = [];
  for (const [key, record] of Object.entries(lock.packages)) {
    if (!key) continue;
    const requested = key.split('node_modules/').at(-1);
    const name = record.name ?? requested;
    const { version, integrity, resolved } = record;
    const platformAlias = requested === '@openai/codex-linux-x64' && name === '@openai/codex' && /^\d+\.\d+\.\d+-linux-x64$/.test(version);
    const decision = reviewed[name + '@' + version];
    if ((agentPackages.has(name) && !decision) || (reviewedAliases.has(requested) && decision?.alias !== requested)) {
      violations.push(key);
      continue;
    }
    const expected = decision?.source ?? 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz';
    if (record.link || !key.startsWith('node_modules/') || (requested !== name && !platformAlias && decision?.alias !== requested) || !version || resolved !== expected || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) || (decision && decision.integrity !== integrity) || Boolean(record.hasInstallScript) !== Boolean(decision?.script)) violations.push(key);
  }
  return violations;
}

const replacements = [/\b(?:npm|pnpm|bun)\s+pack\s+(?:\S*\/)?node_modules\/(?:@(?:anthropic-ai\/claude-code|openai\/codex|google\/gemini-cli|qwen-code\/qwen-code)|opencode-ai)\b/iu, /(?:@(?:anthropic-ai\/claude-code|openai\/codex|google\/gemini-cli|qwen-code\/qwen-code)|opencode-ai)@(?:npm:|https?:|file:|github:|git\+)/iu, /\bgit\s+clone\b[^\n]*github\.com\/(?:sst\/opencode|anomalyco\/opencode|anthropics\/claude-code)(?:\.git|\/archive|\s|$)/imu, /\b(?:python3?|node|bun)\s+[^\n]{0,100}(?:edit|patch|replace|rewrite)[^\n]{0,160}node_modules\/(?:@google\/gemini-cli|@openai\/codex|@anthropic-ai\/claude-code|@qwen-code\/qwen-code)/iu];
// Inspect the destination, since reading a stock installation for verification
// is allowed. Track literal assignments across lines within the same script.
const installation = /(?:node_modules\/(?:@(?:anthropic-ai\/claude-code|openai\/codex(?:-[\w-]+)?|google\/gemini-cli|qwen-code\/qwen-code)|opencode-ai)|\/bin\/(?:agy|claude|codex|gemini|qwen|opencode))(?=[/"'\x60)\s\]]|$)/iu;
// PATH lookups also target installed files, including command-stream
// receipts whose stdout is trimmed and assigned to a second variable.
const lookup = /\b(?:which|command\s+-v|type\s+-P)\s+["']?(?:claude|codex|gemini|qwen|agy|opencode)\b/iu;
function writesInstallation(source) {
  if (!installation.test(source) && !lookup.test(source)) return false;
  const targets = new Set();
  const installed = value =>
    installation.test(value) ||
    lookup.test(value) ||
    targets.has(
      value
        .trim()
        .replace(/^await\s+/u, '')
        .match(/^["']?\$?\{?([\w$]+)/u)?.[1]
    );
  for (const line of source.split('\n')) {
    if (lookup.test(line) && /(?:\bsed\s+-i\S*\s+[^;&|]*\s+|\b(?:cp|mv|install|tee)\s+[^;&|]*\s+|>>?\s*)["']?\$\((?:which|command|type)\s/u.test(line)) return true;
    const assignment = line.match(/^\s*(?:(?:const|let|var|export|local|ENV|ARG)\s+)?([\w$]+)\s*=\s*(.+)$/u);
    if (assignment) {
      if (installed(assignment[2])) targets.add(assignment[1]);
      else targets.delete(assignment[1]);
    }
    // These adapters live outside Bun's upstream package and bin directories.
    const adapter = /^COPY --chmod=0755 scripts\/image-agentic-cli\.sh \/home\/box\/\.local\/bin\/(?:codex|gemini|opencode)$/u.test(line);
    const destination = line.match(/^\s*(?:COPY|ADD)\s+.*[\s,]([^\s,]+)\s*$/iu)?.[1];
    if (!adapter && destination && installed(destination)) return true;
    const python = line.match(/(Path\([^)]*\)|[\w$]+)\.(?:write_text|write_bytes)\s*\(/u)?.[1];
    if (python && installed(python)) return true;
    for (const match of line.matchAll(/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream)\s*\(\s*([^,;]+)/gu)) {
      if (installed(match[1])) return true;
    }
    for (const copy of line.matchAll(/\b(?:copyFile(?:Sync)?|copyfile|copy2?|rename(?:Sync)?|replace)\s*\([^,;]+,\s*([^,;]+)/gu)) {
      if (installed(copy[1])) return true;
    }
    for (const command of line.matchAll(/(?:^|[\s;&|])(?:cp|mv|ln|install|tee)\s+([^;&|\n]+)/gu)) {
      const target = command[1]
        .split(/\s+(?:#|\d*>)/u, 1)[0]
        .trim()
        .split(/\s+/)
        .at(-1);
      if (installed(target)) return true;
    }
    const shell = line.match(/(?:\bsed\s+-i\S*\s+.*?\s+|(?:^|\s)>>?\s*)(\S+)/u)?.[1];
    if (shell && installed(shell)) return true;
  }
  return false;
}
// A dependency with a stock name may resolve to a completely different
// distribution, even in an experimental package with no tracked lockfile.
function substitutesAgent(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([name, selection]) => {
    if (typeof selection !== 'string') return substitutesAgent(selection);
    return /(?:^|\/)(?:@(?:anthropic-ai\/claude-code|openai\/codex|google\/gemini-cli|qwen-code\/qwen-code)|opencode-ai)(?:@[^/]+)?$/u.test(name) && /[:/\\]/u.test(selection);
  });
}

export function prohibited(file, source) {
  if (path.basename(file) === 'package.json') {
    const pkg = JSON.parse(source);
    if (['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies', 'overrides', 'resolutions', 'pnpm'].some(key => substitutesAgent(pkg[key]))) return true;
  }
  // A test asserting the patch installer is absent cannot install it.
  source = source.replace(/^[ \t]*assert\.strictEqual\(packageJson\.dependencies\?\.\[['"]patch-package['"]\],\s*undefined\);[ \t]*$/gmu, '');
  source = source.replace(/\\\r?\n/g, ' ');
  return paths.test(file) || writesInstallation(source) || [...operations, ...replacements].some(pattern => pattern.test(source));
}
export async function inspect(root) {
  const { stdout } = await promisify(execFile)('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  const violations = [];
  const tracked = new Set(stdout.split('\0'));
  for (const file of tracked) {
    if (!file || (path.resolve(root) === process.cwd() && /^(?:scripts\/check-upstream-agents|tests\/upstream-agents)\.mjs$/u.test(file))) continue;
    let full = path.join(root, file);
    const stat = await lstat(full);
    if (/^(?:package-lock|npm-shrinkwrap)\.json$/iu.test(path.basename(file))) {
      if (!stat.isFile()) throw new Error('Redirected npm lock');
      for (const name of inspectLock(JSON.parse(await readFile(full, 'utf8')))) violations.push(file + ' ' + name);
      continue;
    }
    // Commander shares Python helpers through relative links. Only inspect a
    // tracked regular target, under the name the interpreter sees.
    if (stat.isSymbolicLink()) {
      const target = await readlink(full);
      full = path.resolve(path.dirname(full), target);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (path.isAbsolute(target) || !relative || !tracked.has(relative) || !(await lstat(full)).isFile()) {
        violations.push(file);
        continue;
      }
    } else if (!stat.isFile()) continue;
    // An interpreter can run a helper even if its executable bit is unset.
    if (!(stat.mode & 0o111) && path.extname(file) && !/(?:Dockerfile|Containerfile|Makefile|\.(?:[cm]?[jt]sx?|py|rs|go|rb|pl|lua|[cz]?sh|bash|fish|cmd|bat|ps1|psm1|ya?ml|patch|diff|toml)(?:\.in)?$|package\.json$)/iu.test(file)) continue;
    if (prohibited(file, await readFile(full, 'utf8'))) violations.push(file);
  }
  return violations;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const violations = await inspect(process.argv[2] || process.cwd());
  for (const file of violations) console.error('Agent source build or modification refused in ' + file);
  if (violations.length) process.exitCode = 1;
}
