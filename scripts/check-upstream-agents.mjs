#!/usr/bin/env node
/** Inspect tracked sources, including indirect jobs and experimental tools. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, lstat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const reviewed = JSON.parse(await readFile(new URL('../docs/case-studies/issue-4461/installation-review.json', import.meta.url), 'utf8'));

const paths = /(?:^|\/)(?:(?:assemble|install|publish|build|apply|verify)[-_](?:custom|native)[-_](?:codex|gemini|qwen)(?![-_]command)|custom-codex-build|update-native-digests|installed-admission-replay|fake-registry-variant-install)|^src\/native-(?:codex|gemini)\//iu;
const operations = [/\b(?:HIVE_MIND_BUILD_CUSTOM_CODEX|build_custom_codex|installNative(?:Gemini|Codex)|patch-package|patchedDependencies)\b/iu, /(?:git\s+clone|curl|wget)[^\n]*github\.com\/(?:openai\/codex|google-gemini\/gemini-cli|qwenlm\/qwen-code)(?:\.git|\/archive|\s|$)/imu, /(?:cargo (?:build|install)|npm run build|go build|git apply|patch -p|sed -i|writeFile(?:Sync)?\(|write_text\(|write_bytes\()[^\n]{0,240}(?:codex-rs|node_modules\/(?:@openai\/codex|@google\/gemini-cli|@qwen-code\/qwen-code|@anthropic-ai\/claude-code)|\/bundle\/gemini\.js|\/bin\/agy\b)/iu, /(?:codex-rs|@google\/gemini-cli|@qwen-code\/qwen-code)[^\n]{0,180}(?:cargo build|git apply|apply_(?:reads|coordination)|make .*patch)/iu, /^(?:diff --git|\+\+\+ |--- ).*(?:codex-rs\/|bundle\/gemini\.js|chunks\/chunk-.*\.js)/imu];
// Optional binary aliases use the vendor package with a platform suffix.
// Other substitutions need an explicit review before installation.
export function inspectLock(lock) {
  if (!lock.packages?.['']) throw new Error('Missing npm lock packages');
  const violations = [];
  for (const [key, record] of Object.entries(lock.packages)) {
    if (!key) continue;
    const requested = key.split('node_modules/').at(-1);
    const name = record.name ?? requested;
    const { version, integrity, resolved } = record;
    const alias = requested === '@openai/codex-linux-x64' && name === '@openai/codex' && /^\d+\.\d+\.\d+-linux-x64$/.test(version);
    const decision = reviewed[name + '@' + version];
    const expected = decision?.source ?? 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz';
    if (record.link || !key.startsWith('node_modules/') || (requested !== name && !alias) || !version || resolved !== expected || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) || (decision && decision.integrity !== integrity) || Boolean(record.hasInstallScript) !== Boolean(decision?.script)) violations.push(key);
  }
  return violations;
}

const replacements = [/\b(?:npm|pnpm|bun)\s+pack\s+(?:\S*\/)?node_modules\/(?:@(?:anthropic-ai\/claude-code|openai\/codex|google\/gemini-cli|qwen-code\/qwen-code)|opencode-ai)\b/iu, /(?:@(?:anthropic-ai\/claude-code|openai\/codex|google\/gemini-cli|qwen-code\/qwen-code)|opencode-ai)@(?:npm:|https?:|file:|github:|git\+)/iu, /\bgit\s+clone\b[^\n]*github\.com\/(?:sst\/opencode|anomalyco\/opencode|anthropics\/claude-code)(?:\.git|\/archive|\s|$)/imu, /\b(?:cp|mv|install|tee)\s+[^\n]{0,200}\/bin\/(?:agy|claude|codex|gemini|qwen|opencode)(?:\s|$)/imu, /\b(?:python3?|node|bun)\s+[^\n]{0,100}(?:edit|patch|replace|rewrite)[^\n]{0,160}node_modules\/(?:@google\/gemini-cli|@openai\/codex|@anthropic-ai\/claude-code|@qwen-code\/qwen-code)/iu];
export function prohibited(file, source) {
  // A test asserting the patch installer is absent cannot install it.
  source = source.replace(/^[ \t]*assert\.strictEqual\(packageJson\.dependencies\?\.\[['"]patch-package['"]\],\s*undefined\);[ \t]*$/gmu, '');
  source = source.replace(/\\\r?\n/g, ' ');
  return paths.test(file) || [...operations, ...replacements].some(pattern => pattern.test(source));
}
export async function inspect(root) {
  const { stdout } = await promisify(execFile)('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  const violations = [];
  for (const file of stdout.split('\0')) {
    if (!file || /^(?:scripts\/check-upstream-agents|tests\/upstream-agents)\.mjs$/u.test(file)) continue;
    const full = path.join(root, file);
    const stat = await lstat(full);
    if (path.resolve(root) === process.cwd() && path.basename(file) === 'package-lock.json') {
      if (!stat.isFile()) throw new Error('Redirected npm lock');
      for (const name of inspectLock(JSON.parse(await readFile(full, 'utf8')))) violations.push(file + ' ' + name);
    }
    if (!stat.isFile()) continue;
    if (!(stat.mode & 0o111) && !/(?:Dockerfile|Containerfile|Makefile|\.(?:[cm]?[jt]sx?|py|rs|go|rb|[cz]?sh|bash|ps1|ya?ml|patch|diff|toml)$|package\.json$)/iu.test(file)) continue;
    if (prohibited(file, await readFile(full, 'utf8'))) violations.push(file);
  }
  return violations;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const violations = await inspect(process.argv[2] || process.cwd());
  for (const file of violations) console.error('Agent source build or modification refused in ' + file);
  if (violations.length) process.exitCode = 1;
}
