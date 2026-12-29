#!/usr/bin/env node
/** Inspect tracked sources, including indirect jobs and experimental tools. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, lstat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const paths = /(?:^|\/)(?:(?:assemble|install|publish|build|apply|verify)[-_](?:custom|native)[-_](?:codex|gemini|qwen)(?![-_]command)|custom-codex-build|update-native-digests|installed-admission-replay|fake-registry-variant-install)|^src\/native-(?:codex|gemini)\//iu;
const operations = [/\b(?:HIVE_MIND_BUILD_CUSTOM_CODEX|build_custom_codex|installNative(?:Gemini|Codex)|patch-package|patchedDependencies)\b/iu, /(?:git\s+clone|curl|wget)[^\n]*github\.com\/(?:openai\/codex|google-gemini\/gemini-cli|qwenlm\/qwen-code)(?:\.git|\/archive|\s|$)/imu, /(?:cargo (?:build|install)|npm run build|go build|git apply|patch -p|sed -i|writeFile(?:Sync)?\(|write_text\(|write_bytes\()[^\n]{0,240}(?:codex-rs|node_modules\/(?:@openai\/codex|@google\/gemini-cli|@qwen-code\/qwen-code|@anthropic-ai\/claude-code)|\/bundle\/gemini\.js|\/bin\/agy\b)/iu, /(?:codex-rs|@google\/gemini-cli|@qwen-code\/qwen-code)[^\n]{0,180}(?:cargo build|git apply|apply_(?:reads|coordination)|make .*patch)/iu, /^(?:diff --git|\+\+\+ |--- ).*(?:codex-rs\/|bundle\/gemini\.js|chunks\/chunk-.*\.js)/imu];
export function prohibited(file, source) {
  // A test asserting the patch installer is absent cannot install it.
  source = source.replace(/^[ \t]*assert\.strictEqual\(packageJson\.dependencies\?\.\[['"]patch-package['"]\],\s*undefined\);[ \t]*$/gmu, '');
  return paths.test(file) || operations.some(pattern => pattern.test(source));
}
export async function inspect(root) {
  const { stdout } = await promisify(execFile)('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  const violations = [];
  for (const file of stdout.split('\0')) {
    if (!file || /^(?:scripts\/check-upstream-agents|tests\/upstream-agents)\.mjs$/u.test(file)) continue;
    const full = path.join(root, file);
    const stat = await lstat(full);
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
