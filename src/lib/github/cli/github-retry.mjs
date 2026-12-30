#!/usr/bin/env node
/**
 * Run one command, retrying it while it fails with a transient GitHub/network
 * fault - the shell-script face of `retryGitHubOperation` (issue #3552).
 *
 *   node scripts/github-retry.mjs gh release upload "$tag" "$@" --clobber
 *   node scripts/github-retry.mjs git fetch origin "$BASE_REF"
 *
 * The same classifier and policy as the JavaScript code decide what is a
 * GitHub operation and which failures are transient, so shell scripts and
 * workflow steps never grow their own retry loops or pattern lists. A command
 * that is not a GitHub operation runs exactly once.
 *
 * Hold small read replies until the last attempt so shell capture never
 * concatenates attempts. Once a large reply streams, replay is unsafe.
 * Echo stderr live and keep its tail for classification.
 *
 * `HIVE_MIND_GITHUB_RETRY_DELAY_MS` overrides the first retry delay (tests).
 *
 * Dependency-free (Node built-ins and the leaf retry module), so it works in
 * workflow steps that run before `npm ci`.
 */

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { classifyGitHubCommand, retryGitHubOperation } from '../operation-retry.mjs';

const runOnce = (command, args, capture) =>
  new Promise(resolve => {
    const child = spawn(command, args, { stdio: ['inherit', capture ? 'pipe' : 'inherit', 'pipe'] });
    const chunks = [];
    let bytes = 0;
    let streamed = false;
    function collect(chunk) {
      bytes += chunk.length;
      if (bytes <= 1024 * 1024) {
        chunks.push(chunk);
        return;
      }
      streamed = true;
      child.stdout.off('data', collect);
      for (const part of chunks) process.stdout.write(part);
      chunks.length = 0;
      process.stdout.write(chunk);
      child.stdout.pipe(process.stdout, { end: false });
    }
    child.stdout?.on('data', collect);
    let stderr = '';
    child.stderr.on('data', chunk => {
      process.stderr.write(chunk);
      stderr = (stderr + chunk).slice(-65536);
    });
    let failed = false;
    function onError(error) {
      failed = true;
      process.stderr.write(`Command execution failed (${error.code ?? 'unknown error'})\n`);
    }
    child.on('error', onError);
    child.stdout?.on('error', onError);
    child.stderr.on('error', onError);
    child.on('close', (code, signal) => resolve({ code: failed ? 127 : (code ?? (signal ? 128 : 1)), stdout: '', stderr, chunks, streamed }));
  });

/**
 * @param {string} command
 * @param {string[]} args
 * @param {object} [retryOptions] - forwarded to `retryGitHubOperation`.
 * @returns {Promise<number>} the exit code of the last attempt.
 */
export const runWithGitHubRetry = async (command, args, retryOptions = {}) => {
  const operation = classifyGitHubCommand(command, args);
  const run = () => runOnce(command, args, operation?.readOnly);
  const result = operation ? await retryGitHubOperation(run, { label: operation.label, noun: operation.tool === 'git' ? 'git' : 'network', retryTruncatedReply: operation.readOnly, ...retryOptions, isFailedResult: outcome => !outcome.streamed && (retryOptions.isFailedResult?.(outcome) ?? outcome.code !== 0) }) : await run();
  for (const chunk of result.chunks) process.stdout.write(chunk);
  if (result.streamed && result.code !== 0) process.stderr.write('Output was partially delivered. Discard it before retrying.\n');
  return result.code;
};

export const isMain = url => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
};

export async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    console.error('Usage: node scripts/github-retry.mjs <command> [args...]');
    process.exit(2);
  }
  const delayMs = Number(process.env.HIVE_MIND_GITHUB_RETRY_DELAY_MS || NaN);
  process.exitCode = await runWithGitHubRetry(command, args, delayMs >= 0 ? { delayMs } : {});
}

if (isMain(import.meta.url)) await main();
