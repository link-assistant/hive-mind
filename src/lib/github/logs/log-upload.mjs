#!/usr/bin/env node
import { sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { currentHost, repositoryUrl as hostingRepositoryUrl } from '../../git-hosting/context.mjs';
import { ensureUseM } from '../../runtime/modules/use-m-bootstrap.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describeCredentialSanitizationFailure, sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { sanitizeLogFileToFileBounded } from '../../logging/sanitize-worker.mjs';
import { GH_UPLOAD_LOG_LONG_RUN_ISSUE_URL, GH_UPLOAD_LOG_MAX_RECORD_BYTES, GH_UPLOAD_LOG_REFUSAL_ISSUE_URL, LOG_UPLOAD_ISOLATED_RUN_BYTES, LOG_UPLOAD_MAX_PART_BYTES, detectGhUploadLogSanitizerRefusal } from './gh-upload-log-refusal.mjs';
import { wrapDollarWithGhRetry } from '../rate-limit.mjs';
import { DEFAULT_HEARTBEAT_MS, withWatchdog } from '../../runtime/wait-watchdog.mjs';

// Log upload module for hive-mind
// Uses gh-upload-log for uploading log files to GitHub

// Use use-m to dynamically import modules for cross-runtime compatibility
if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}
const use = globalThis.use;

// Use command-stream for consistent $ behavior across runtimes.
// Issue #3552: wrapped so every `gh`/network `git` it runs is retried.
const { $: rawDollar$ } = await use('command-stream');
const $ = wrapDollarWithGhRetry(rawDollar$);
const $silent = $({ mirror: false, capture: true });

// Import shared library functions
const lib = await import('../../../lib.mjs');
const { log } = lib;

// Import Sentry integration
const sentryLib = await import('../../telemetry/sentry.mjs');
const { reportError } = sentryLib;

const summarizeCommandOutput = value => {
  const text = value?.toString()?.trim() || '';
  if (!text) return '';
  return text.length > 500 ? `${text.slice(0, 500)}... [truncated ${text.length - 500} chars]` : text;
};

export const buildGhUploadLogArgs = ({ logFile, isPublic, description, verbose = false }) => {
  if (!logFile) {
    throw new Error('logFile is required for gh-upload-log');
  }

  const args = [logFile, isPublic ? '--public' : '--private'];

  if (description) {
    args.push('--description', description);
  }
  if (verbose) {
    args.push('--verbose');
  }

  return args;
};

const quoteShellArg = value => {
  const text = String(value);
  if (/^[A-Za-z0-9_./:=@+-]+$/u.test(text)) return text;
  return `"${text.replace(/(["\\$`])/gu, '\\$1')}"`;
};

const formatGhUploadLogCommand = args => `gh-upload-log ${args.map(quoteShellArg).join(' ')}`;

const runGhUploadLogCommand = async (args, { signal }) => {
  const { spawn } = await use('child_process');

  return new Promise(resolve => {
    const child = spawn('gh-upload-log', args, { signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const settle = value => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', chunk => {
      stderr += chunk.toString();
    });
    child.on('error', error => {
      const errorText = stderr ? `${stderr}\n${error.message}` : error.message;
      settle({ code: error.code === 'ENOENT' ? 127 : 1, stdout, stderr: errorText });
    });
    child.on('close', (code, exitSignal) => {
      settle({ code, signal: exitSignal, stdout, stderr });
    });
  });
};

// Compare hostnames, not substrings: `includes('github.com')` also matches
// `github.com.example.net` (CodeQL js/incomplete-url-substring-sanitization).
// gh-upload-log prints one page receipt to stdout. Type labels cannot
// establish the host. A raw link is optional and must refer to the same upload.
function uploadPage(url) {
  if (!url || /[\\?#()[\]<>\p{Cc}\s]/u.test(url)) return null;
  const gist = /^https:\/\/gist\.github\.com\/([\w-]+)\/([a-f\d]+)$/iu.exec(url);
  if (gist) return { type: 'gist', rawPrefix: 'https://gist.githubusercontent.com/' + gist[1] + '/' + gist[2] + '/raw/' };
  const repo = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)(?:\/tree\/([\w.-]+)\/([\w./%-]+))?$/u.exec(url);
  if (!repo || new URL(url).href !== url) return null;
  return { type: 'repository', rawPrefix: 'https://raw.githubusercontent.com/' + repo[1] + '/' + (repo[2] || 'main') + '/' + (repo[3] ? repo[3] + '/' : '') };
}

function verifiedSnippet(host, { id, url } = {}) {
  if (typeof url !== 'string' || /\s/u.test(url)) return false;
  if (host === 'gitlab') return Number.isSafeInteger(id) && id > 0 && /^https:\/\/gitlab\.com\/(?:-\/)?snippets\/([1-9]\d*)$/u.exec(url)?.[1] === String(id);
  return host === 'bitbucket' && typeof id === 'string' && /^https:\/\/bitbucket\.org\/snippets\/[\w-]+\/([\w-]+)(?:\/[\w-]+)?$/u.exec(url)?.[1] === id;
}

function matchingRawUrl(page, rawUrl) {
  if (!page || !rawUrl?.startsWith(page.rawPrefix) || /[\\#()[\]<>\p{Cc}\s]/u.test(rawUrl)) return null;
  const raw = new URL(rawUrl);
  if (raw.href !== rawUrl || !raw.pathname.split('/').at(-1)) return null;
  return rawUrl;
}

export const parseGhUploadLogOutput = outputValue => {
  const output = outputValue?.toString?.() || '';
  const parsed = {
    url: null,
    rawUrl: null,
    type: null,
    chunks: 1,
    repositoryName: null,
    repositoryPath: null,
  };

  const receipts = [...output.matchAll(/^🔗[ \t]+(\S+)[ \t]*$/gmu)];
  const page = receipts.length === 1 && uploadPage(receipts[0][1]);
  if (!page || (output.includes('Type: 📝 Gist') && page.type !== 'gist') || (output.includes('Type: 📦 Repository') && page.type !== 'repository')) return parsed;
  const raw = output.match(/^📄[ \t]+(\S+)[ \t]*$/mu);

  const fileCountMatch = output.match(/File count:[ \t]*(\S+)/i);
  if (fileCountMatch && !/^\d+$/.test(fileCountMatch[1])) return parsed;
  const chunkMatch = output.match(/split into (\d+) chunks/i);
  if (fileCountMatch) {
    parsed.chunks = parseInt(fileCountMatch[1], 10);
  } else if (chunkMatch) {
    parsed.chunks = parseInt(chunkMatch[1], 10);
  }

  if (!Number.isSafeInteger(parsed.chunks) || parsed.chunks < 1) return parsed;
  parsed.url = receipts[0][1];
  parsed.type = page.type;
  if (parsed.chunks === 1) parsed.rawUrl = matchingRawUrl(page, raw?.[1]);

  const repositoryMatch = output.match(/Repository:\s*([^\s\n]+)/i);
  if (repositoryMatch) {
    parsed.repositoryName = repositoryMatch[1].trim();
  }

  const pathMatch = output.match(/Path:\s*([^\s\n]+)/i);
  if (pathMatch) {
    parsed.repositoryPath = pathMatch[1].trim();
  }

  return parsed;
};

/**
 * Fill in `success` and the raw/download URL of a parsed gh-upload-log result.
 * @param {Object} result - Output of {@link parseGhUploadLogOutput}; mutated in place.
 * @param {boolean} verbose
 */
const resolveUploadUrls = async (result, verbose) => {
  // Construct raw URL based on type and chunks
  if (result.url) {
    result.success = true;

    // Never log or publish expiring private links, even on a visibility mismatch.
    if (result.rawUrl?.includes('?')) result.rawUrl = null;
    if (result.type === 'gist' && !result.rawUrl && result.chunks === 1) {
      // For gist: get raw URL from gist API
      const gistId = result.url.split('/').pop();
      try {
        if (verbose) {
          await log(`  🔍 Fetching gist metadata for raw URL resolution (gistId=${gistId})`, { verbose: true });
        }
        const gistDetailsResult = await $silent`gh api gists/${gistId} --jq '{owner: .owner.login, history: .history, fileNames: (.files | keys)}'`;
        if (verbose) {
          await log(`  📥 Gist metadata fetch completed (code=${gistDetailsResult.code ?? 'unknown'})`, { verbose: true });
        }
        if (gistDetailsResult.code === 0) {
          const gistDetails = JSON.parse(gistDetailsResult.stdout.toString());
          const gistOwner = gistDetails.owner;
          const commitSha = gistDetails.history?.[0]?.version;
          const fileNames = Array.isArray(gistDetails.fileNames) ? gistDetails.fileNames : [];
          const fileName = fileNames[0];
          if (fileNames.length !== 1 || !fileName || gistOwner !== new URL(result.url).pathname.split('/')[1]) return;
          const raw = 'https://gist.githubusercontent.com/' + gistOwner + '/' + gistId + '/raw/' + (commitSha ? commitSha + '/' : '') + encodeURIComponent(fileName);
          result.rawUrl = matchingRawUrl(uploadPage(result.url), raw);
          if (verbose) {
            await log(`  🧩 Gist metadata resolved owner=${gistOwner}, commitSha=${commitSha || 'latest'}, fileName=${fileName}`, { verbose: true });
          }
        } else if (verbose) {
          const stderrSummary = summarizeCommandOutput(gistDetailsResult.stderr);
          const stdoutSummary = summarizeCommandOutput(gistDetailsResult.stdout);
          if (stderrSummary) {
            await log(`  ⚠️  Gist metadata stderr: ${stderrSummary}`, { verbose: true });
          }
          if (stdoutSummary) {
            await log(`  ⚠️  Gist metadata stdout: ${stdoutSummary}`, { verbose: true });
          }
        }
      } catch (apiError) {
        if (verbose) {
          await log(`  ⚠️  Could not get gist raw URL: ${apiError.message}`, { verbose: true });
        }
        // Use page URL as fallback
        result.rawUrl = result.url;
      }
    } else if (result.type === 'repository') {
      if (result.rawUrl) {
        // gh-upload-log v0.8+ prints the exact raw/download URL. Prefer it
        // over reconstructing paths, especially for shared repositories.
      } else if (result.chunks === 1) {
        // For single chunk repository: construct raw URL to the file
        // Repository URL format: https://github.com/owner/repo
        // We need to find the actual file name in the repo
        try {
          const repoUrl = result.url;
          const repoMatch = repoUrl.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)(?:\/tree\/([^/]+)\/(.+))?$/);
          const [, repoOwner, repoName, branchName = 'main', treePath = null] = repoMatch || [];
          const repoPath = repoOwner && repoName ? `${repoOwner}/${repoName}` : repoUrl.replace('https://github.com/', '');
          const apiPath = treePath ? `repos/${repoPath}/contents/${treePath}?ref=${branchName}` : `repos/${repoPath}/contents`;
          if (verbose) {
            await log(`  🔍 Fetching repository contents for raw URL resolution (repoPath=${repoPath})`, { verbose: true });
          }
          const contentsResult = await $silent`gh api ${apiPath} --paginate --jq '.[].name'`;
          if (verbose) {
            await log(`  📥 Repository contents fetch completed (code=${contentsResult.code ?? 'unknown'})`, { verbose: true });
          }
          if (contentsResult.code === 0) {
            const files = contentsResult.stdout
              .toString()
              .trim()
              .split('\n')
              .filter(f => f && !f.startsWith('.'));
            if (files.length === 1) {
              const fileName = encodeURIComponent(files[0]);
              const rawPath = treePath ? `${treePath}/${fileName}` : fileName;
              const baseRepoUrl = repoOwner && repoName ? hostingRepositoryUrl(repoOwner, repoName) : repoUrl;
              result.rawUrl = `${baseRepoUrl}/raw/${branchName}/${rawPath}`;
              if (verbose) {
                await log(`  🧩 Repository contents resolved fileName=${fileName}`, { verbose: true });
              }
            }
          } else if (verbose) {
            const stderrSummary = summarizeCommandOutput(contentsResult.stderr);
            const stdoutSummary = summarizeCommandOutput(contentsResult.stdout);
            if (stderrSummary) {
              await log(`  ⚠️  Repository contents stderr: ${stderrSummary}`, { verbose: true });
            }
            if (stdoutSummary) {
              await log(`  ⚠️  Repository contents stdout: ${stdoutSummary}`, { verbose: true });
            }
          }
        } catch (apiError) {
          if (verbose) {
            await log(`  ⚠️  Could not get repo file raw URL: ${apiError.message}`, { verbose: true });
          }
          // For single chunk, try common pattern
          result.rawUrl = result.url;
        }
      } else {
        // For multiple chunks: link to repository itself (not raw)
        result.rawUrl = result.url;
      }
    }
  }
};

// Issue #2301: a 165 MB log died on a single `git push` that GitHub answered
// with "RPC failed; HTTP 408", and nothing at all was posted on the pull
// request. One try was all the log ever got. The whole upload is now retried
// with backoff, and when it still fails the complete log is re-sent as smaller
// parts, each with its own retries, because a smaller push is what gets past
// the timeout. Every part is uploaded, so the published log stays complete
// (issue #1678: a truncated log is never presented instead).
export const LOG_UPLOAD_RETRY_DELAYS_MS = Object.freeze([30_000, 120_000]);
export const LOG_UPLOAD_PART_RETRY_DELAYS_MS = Object.freeze([15_000, 60_000]);
export const LOG_UPLOAD_PART_SIZE_BYTES = 25 * 1024 * 1024;
/** Issue #4091: one gh-upload-log attempt (or the sanitize pass) may take this long before it is given up. */
export const LOG_UPLOAD_ATTEMPT_DEADLINE_MS = 45 * 60 * 1000;
export const LOG_SANITIZE_DEADLINE_MS = 60 * 60 * 1000;

const defaultSleep = interruptibleDelay;

const formatDelay = ms => (ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000}m` : `${Math.round(ms / 1000)}s`);

/**
 * Pick the lines of a failed gh-upload-log run that explain the failure, e.g.
 * "error: RPC failed; HTTP 408 curl 22 ...", without its option dump and stack.
 * @param {string} output - Combined stdout and stderr of gh-upload-log.
 * @returns {string} At most 1500 characters; empty when there is no output.
 */
export const summarizeUploadFailure = output => {
  const lines = String(output || '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const explanatory = [...new Set(lines.filter(line => /\b(error|fatal|failed|denied|timed? ?out|HTTP \d{3})\b/i.test(line) && !/^at\s/.test(line)))];
  const picked = (explanatory.length > 0 ? explanatory : lines).slice(-6).join('\n');
  return picked.length > 1500 ? `…${picked.slice(-1500)}` : picked;
};

/**
 * Whether gh-upload-log failed because the token cannot publish or authenticate.
 * Installation tokens cannot create Gists; retries and splitting cannot grant
 * that permission. Secondary rate limits are also HTTP 403 and remain retryable.
 * @param {string} output - Combined stdout and stderr of gh-upload-log.
 * @returns {boolean}
 */
export const isPermanentUploadFailure = output => /Resource not accessible by (?:integration|personal access token)|Bad credentials|requires authentication/i.test(String(output));

// Issue #4042: a gh-upload-log sanitizer refusal is deterministic (see the module).
export { GH_UPLOAD_LOG_LONG_RUN_ISSUE_URL, GH_UPLOAD_LOG_MAX_RECORD_BYTES, GH_UPLOAD_LOG_REFUSAL_ISSUE_URL, LOG_UPLOAD_ISOLATED_RUN_BYTES, LOG_UPLOAD_MAX_PART_BYTES, detectGhUploadLogSanitizerRefusal };

/**
 * Split a log into parts of about `partSizeBytes` each, cutting after a newline
 * so lines stay whole. Issue #4042: a line that would grow a part past
 * `maxPartSizeBytes` is cut there instead, at a UTF-8 character boundary, so no
 * part holds a record over gh-upload-log's 64 MiB limit. Concatenating the parts
 * in order always gives back the exact log.
 *
 * Upstream sensitive-data-sanitizer#172 makes gh-upload-log 0.13.2 refuse
 * (`ERR_SANITIZATION`) an ASCII letter/digit run of about 4 MiB (zero-filled
 * binary as base64) near any non-Latin-1 character, such as Hive Mind's emoji.
 * So no part holds more than `isolatedRunBytes` of one such run together with a
 * non-ASCII byte: the part is cut where the run reaches that length, or before
 * the first non-ASCII byte after it (always a UTF-8 lead byte).
 * @param {Object} [options.stats] - Receives `cutLines`, the number of overlong
 *   line cuts, and `isolatedRuns`, the number of cuts that isolate a long run.
 * @returns {Promise<string[]>} Part paths in order.
 */
export const splitLogIntoLineAlignedParts = async ({ sourcePath, directory, baseName = 'session-log', partSizeBytes = LOG_UPLOAD_PART_SIZE_BYTES, maxPartSizeBytes = Math.max(partSizeBytes, Math.min(partSizeBytes * 2, LOG_UPLOAD_MAX_PART_BYTES)), isolatedRunBytes = LOG_UPLOAD_ISOLATED_RUN_BYTES, stats = {} }) => {
  if (![partSizeBytes, maxPartSizeBytes, isolatedRunBytes].every(value => Number.isSafeInteger(value) && value > 0) || maxPartSizeBytes < partSizeBytes) throw new RangeError('Invalid log part size');
  const { createReadStream } = await import('node:fs');
  const parts = [];
  let handle = null;
  let written = 0;
  // Per part: the current ASCII letter/digit run, and whether the part already
  // holds a long run or a non-ASCII byte. A run continues across read chunks.
  let run = 0;
  let hasLongRun = false;
  let hasNonAscii = false;
  stats.cutLines = 0;
  stats.isolatedRuns = 0;
  const closePart = async () => {
    await handle?.close();
    handle = null;
    run = 0;
    hasLongRun = false;
    hasNonAscii = false;
  };
  // First index in [from, to) where the part must end, or -1; consumes the bytes before it.
  const isolationCut = (buffer, from, to) => {
    for (let index = from; index < to; index++) {
      const byte = buffer[index];
      if ((byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122)) {
        if (++run >= isolatedRunBytes) {
          if (hasNonAscii) return index;
          hasLongRun = true;
        }
        continue;
      }
      run = 0;
      if (byte >= 0x80 && !hasNonAscii) {
        if (hasLongRun) return index;
        hasNonAscii = true;
      }
    }
    return -1;
  };
  const writeRaw = async buffer => {
    if (!handle) {
      const partPath = path.join(directory, `${baseName}.part-${parts.length + 1}.log`);
      parts.push(partPath);
      handle = await fs.open(partPath, 'w', 0o600);
      written = 0;
    }
    for (let offset = 0; offset < buffer.length;) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
      if (!bytesWritten) throw new Error('Short write while splitting sanitized log');
      offset += bytesWritten;
      written += bytesWritten;
    }
  };
  const write = async buffer => {
    let start = 0;
    while (start < buffer.length) {
      const cut = isolationCut(buffer, start, buffer.length);
      if (cut === -1) {
        await writeRaw(buffer.subarray(start));
        return;
      }
      if (cut > start) await writeRaw(buffer.subarray(start, cut));
      if (handle) {
        await closePart();
        stats.isolatedRuns++;
      }
      start = cut;
    }
  };
  try {
    for await (const chunk of createReadStream(sourcePath, { highWaterMark: 1024 * 1024 })) {
      let offset = 0;
      while (offset < chunk.length) {
        if (!handle || written < partSizeBytes) {
          const room = handle ? partSizeBytes - written : partSizeBytes;
          const end = Math.min(chunk.length, offset + room);
          await write(chunk.subarray(offset, end));
          offset = end;
          continue;
        }
        const room = Math.max(0, maxPartSizeBytes - written);
        const newline = chunk.indexOf(10, offset);
        if (newline !== -1 && newline + 1 - offset <= room) {
          await write(chunk.subarray(offset, newline + 1));
          offset = newline + 1;
          await closePart();
        } else if (chunk.length - offset <= room) {
          await write(chunk.subarray(offset));
          offset = chunk.length;
        } else {
          // Overlong line: cut it at the cap, moving past UTF-8 continuation
          // bytes (0b10xxxxxx, at most 3) so no character is split. A sequence
          // that continues into the next chunk is finished there first.
          let end = offset + room;
          while (end < chunk.length && (chunk[end] & 0xc0) === 0x80) end++;
          if (end > offset) await write(chunk.subarray(offset, end));
          offset = end;
          if (end < chunk.length) {
            await closePart();
            stats.cutLines++;
          }
        }
      }
    }
  } finally {
    await handle?.close();
  }
  // Name the parts "N-of-M" once M is known, so every uploaded file says where it belongs.
  const named = [];
  for (const [index, partPath] of parts.entries()) {
    const finalPath = path.join(directory, `${baseName}.part-${index + 1}-of-${parts.length}.log`);
    await fs.rename(partPath, finalPath);
    named.push(finalPath);
  }
  return named;
};

const MB = 1024 * 1024;
/** "41.0 MB of 114.0 MB sanitized (36%)" */
export const describeSanitizeProgress = (doneBytes, totalBytes) => {
  const pct = totalBytes > 0 ? Math.min(100, Math.floor((doneBytes / totalBytes) * 100)) : 0;
  return `${(doneBytes / MB).toFixed(1)} MB of ${(totalBytes / MB).toFixed(1)} MB sanitized (${pct}%)`;
};

/**
 * Run gh-upload-log until it reports a URL, waiting `delaysMs[i]` before retry i+1.
 * A gh-upload-log sanitizer refusal (issue #4042) is returned at once as `refused`.
 * @returns {Promise<{ok: boolean, parsed: Object|null, output: string, attempts: number, permanent?: boolean, refused?: string}>}
 */
const runUploadWithRetries = async ({ commandArgs, runUpload, sleep, delaysMs, label, verbose, watch = {} }) => {
  const maxAttempts = delaysMs.length + 1;
  let output = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (verbose) {
      await log(`  📤 Running: ${formatGhUploadLogCommand(commandArgs)}`, { verbose: true });
    }
    // Issue #4091: a heartbeat line every 30 s while gh-upload-log runs, and a
    // deadline after which the upload is given up instead of waited for.
    const controller = new AbortController();
    const uncertain = reason => ({ ok: false, parsed: null, output: 'Upload unconfirmed. Verify the remote log before retrying. ' + reason, attempts: attempt, uncertain: true });
    const watched = await withWatchdog(
      `uploading the ${label} (attempt ${attempt}/${maxAttempts})`,
      async () => {
        try {
          return await runUpload(commandArgs, { signal: controller.signal });
        } catch (error) {
          return { code: null, stderr: error?.message || 'Upload command interrupted' };
        }
      },
      {
        log: line => log(line),
        deadlineMs: watch.attemptDeadlineMs ?? LOG_UPLOAD_ATTEMPT_DEADLINE_MS,
        heartbeatMs: watch.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
        now: watch.now,
        timers: watch.timers,
        onTimeout: async () => {
          controller.abort();
          return { decision: 'give up this upload (the session continues without it)' };
        },
      }
    );
    if (watched.timedOut) {
      output = `gh-upload-log did not finish within ${formatDelay(watch.attemptDeadlineMs ?? LOG_UPLOAD_ATTEMPT_DEADLINE_MS)}`;
      return uncertain(output);
    }
    const uploadResult = watched.value || {};
    const stdout = uploadResult.stdout?.toString() || '';
    output = sanitizeTerminalText(stdout + '\n' + (uploadResult.stderr?.toString() || ''));
    if (uploadResult.code === 0 && !uploadResult.signal) {
      const parsed = parseGhUploadLogOutput(stdout);
      if (parsed.url && !/^🔗\s/mu.test(uploadResult.stderr?.toString() || '')) return { ok: true, parsed, output, attempts: attempt };
      return uncertain('gh-upload-log exited 0 without a valid log receipt.');
    }
    await log(`  ⚠️  gh-upload-log failed (${label}, attempt ${attempt}/${maxAttempts}): ${summarizeUploadFailure(output)}`, { level: 'warning' });
    if (uploadResult.signal || !Number.isInteger(uploadResult.code) || /^(?:🔗|📄)\s|connection reset|ECONNRESET|socket hang up|\bEOF\b|timed? ?out|ETIMEDOUT|(?:create gist|POST).*HTTP 5\d\d/im.test(output)) return uncertain(summarizeUploadFailure(output));
    const refusal = uploadResult.code !== 0 ? detectGhUploadLogSanitizerRefusal(output) : null;
    if (refusal) {
      await log(`  ⚠️  gh-upload-log's own sanitizer refused the ${label} (${refusal}); the same bytes are refused every time, so not retrying (${GH_UPLOAD_LOG_REFUSAL_ISSUE_URL})`);
      return { ok: false, parsed: null, output, attempts: attempt, refused: refusal };
    }
    if (uploadResult.code !== 0 && isPermanentUploadFailure(output)) {
      await log(`  ⚠️  The GitHub token may not publish logs (e.g. a workflow GITHUB_TOKEN cannot create gists); not retrying the ${label} upload`);
      return { ok: false, parsed: null, output, attempts: attempt, permanent: true };
    }
    // 127: gh-upload-log is not installed; waiting will not change that.
    const permanent = uploadResult.code === 127 || isPermanentUploadFailure(output);
    if (permanent || attempt === maxAttempts) {
      return { ok: false, parsed: null, output, attempts: attempt, permanent };
    }
    const delayMs = delaysMs[attempt - 1];
    await log(`  🔁 Retrying the ${label} upload in ${formatDelay(delayMs)} (attempt ${attempt + 1}/${maxAttempts})...`);
    await sleep(delayMs);
  }
  return { ok: false, parsed: null, output, attempts: maxAttempts };
};

/**
 * Upload a log file using gh-upload-log command
 * @param {Object} options - Upload options
 * @param {string} options.logFile - Path to the log file to upload
 * @param {boolean} options.isPublic - Whether to make the upload public
 * @param {string} options.description - Description for the upload
 * @param {boolean} [options.verbose=false] - Enable verbose logging
 * @param {boolean} [options.installationToken=false] - The token cannot create gists (`ghs_`); with `publishToBranch`, skip gh-upload-log
 * @returns {Promise<{success: boolean, url: string|null, rawUrl: string|null, type: 'gist'|'repository'|null, chunks: number, repositoryName?: string|null, repositoryPath?: string|null, parts?: Object[], attempts?: number, failureReason?: string}>}
 *   `parts` is set when the log was published as several parts (issue #2301); `failureReason` when it was not published.
 */
export const uploadLogWithGhUploadLog = async ({ logFile, isPublic, description, verbose = false, runUpload = runGhUploadLogCommand, sleep = defaultSleep, retryDelaysMs = LOG_UPLOAD_RETRY_DELAYS_MS, partRetryDelaysMs = LOG_UPLOAD_PART_RETRY_DELAYS_MS, partSizeBytes = LOG_UPLOAD_PART_SIZE_BYTES, publishToBranch = null, installationToken = false, sanitize = sanitizeLogFileToFileBounded, watch = {} }) => {
  const result = { success: false, url: null, rawUrl: null, type: null, chunks: 1 };
  let privateTempDirectory = null;
  let sanitized = false;

  try {
    const sanitizedDescription = description ? await sanitizeForPublication(description) : description;
    privateTempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-mind-log-upload-'));
    await fs.chmod(privateTempDirectory, 0o700);
    const privateLogFile = path.join(privateTempDirectory, 'sanitized.log');
    const fallback = async () => {
      if (publishToBranch) {
        const publication = await publishToBranch(privateLogFile);
        if (publication?.success && publication.url) {
          Object.assign(result, publication);
          delete result.failureReason;
        } else if (publication?.failureReason) {
          await log(`  ⚠️  Branch log publication failed: ${publication.failureReason}`);
        }
      }
      return result;
    };
    // Issue #2189: this used to be readFile → sanitizeForPublication → writeFile,
    // i.e. three full-size copies of the log in the heap at once. A 134 MB
    // transcript reliably killed the run with "Reached heap limit". The streaming
    // sanitizer holds one block (1 MiB) at a time, so cost no longer scales with
    // log size. This is now the ONLY place `--attach-logs` sanitizes the log.
    // Large logs additionally run in a heap-capped worker, so a residual blow-up
    // costs one thread and one failed upload instead of the whole session.
    // Issue #4091: sanitizing 113 MB took 34 minutes with no output at all. The
    // heartbeat reports how much of the sanitized copy is written so far.
    const sourceSize = (await fs.stat(logFile)).size;
    const sanitizing = await withWatchdog(
      'sanitizing the log',
      async () => {
        const pass = () =>
          sanitize({
            sourcePath: logFile,
            destPath: privateLogFile,
            onWorkerFallback: ({ error }) => log(`  ⚠️  Sanitize worker unavailable (${error?.message || error}); sanitizing in-process`, { verbose: true }),
          });
        try {
          return await pass();
        } catch (error) {
          // Only repeat a local I/O failure. Never retry a detector refusal or
          // a remote mutation, and never append to an interrupted first pass.
          if (!['EAGAIN', 'EINTR', 'EBUSY'].includes(error?.code)) throw error;
          await fs.rm(privateLogFile, { force: true });
          await log('  Retrying full log sanitization after ' + error.code);
          await sleep(250);
          return pass();
        }
      },
      {
        log: line => log(line),
        deadlineMs: watch.sanitizeDeadlineMs ?? LOG_SANITIZE_DEADLINE_MS,
        heartbeatMs: watch.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
        now: watch.now,
        timers: watch.timers,
        describe: async () => describeSanitizeProgress((await fs.stat(privateLogFile).catch(() => ({ size: 0 }))).size, sourceSize),
        onTimeout: async () => ({ decision: 'give up this upload (the session continues without it)' }),
      }
    );
    if (sanitizing.timedOut) throw new Error(`sanitizing the log did not finish within ${formatDelay(watch.sanitizeDeadlineMs ?? LOG_SANITIZE_DEADLINE_MS)}`);
    sanitized = true;
    const sanitizeStats = sanitizing.value || {};
    if (verbose) {
      await log(`  🧼 Streamed sanitize: ${sanitizeStats.sourceSize} bytes in ${sanitizeStats.blocks} block(s)${sanitizeStats.forcedReleases > 0 ? `, ${sanitizeStats.forcedReleases} forced release(s)` : ''}${sanitizeStats.worker ? ' (bounded worker)' : ''}`, { verbose: true });
    }

    if (currentHost().name !== 'github') {
      // Only send the sanitized file to the selected host. Reading an entire
      // large log for a JSON or multipart request would defeat bounded upload.
      if ((await fs.stat(privateLogFile)).size <= MB) {
        try {
          const { getProvider } = await import('../../git-hosting/index.mjs');
          const receipt = await getProvider().createGist({ filePath: privateLogFile, description: sanitizedDescription, isPublic });
          if (verifiedSnippet(currentHost().name, receipt)) return { ...result, success: true, url: receipt.url, type: 'snippet', attempts: 1 };
          throw new Error('Missing or mismatched snippet receipt');
        } catch (error) {
          result.failureReason = summarizeUploadFailure(sanitizeTerminalText(error?.message || 'Snippet request failed'));
          if (![400, 401, 403, 404, 405, 413, 415, 422, 429].includes(error?.status)) return { ...result, uncertain: true, attempts: 1, failureReason: 'Upload unconfirmed. Verify the remote log before retrying. ' + result.failureReason };
        }
      } else result.failureReason = 'Log exceeds the in-memory snippet limit';
      return await fallback();
    }

    const commandArgs = buildGhUploadLogArgs({
      logFile: privateLogFile,
      isPublic,
      description: sanitizedDescription,
      verbose,
    });

    // Issue #4221: an installation token (the Actions GITHUB_TOKEN or an App
    // token) cannot create a gist or read GET /user, so gh-upload-log fails on
    // every such run and prints its own ❌ and stack trace before the branch
    // fallback preserves the log. Go to that fallback directly.
    if (installationToken && publishToBranch) {
      await log('  ℹ️  The GitHub token is an installation token, which cannot create gists or read the authenticated user; publishing the log on the pull request branch instead of running gh-upload-log');
      result.attempts = 0;
      result.failureReason = 'an installation token cannot create gists or read the authenticated user';
      return await fallback();
    }

    const whole = await runUploadWithRetries({ commandArgs, runUpload, sleep, delaysMs: retryDelaysMs, label: 'log', verbose, watch });
    result.attempts = whole.attempts;
    if (whole.ok) {
      Object.assign(result, whole.parsed);
      await resolveUploadUrls(result, verbose);
    } else {
      result.failureReason = whole.uncertain ? whole.output : summarizeUploadFailure(whole.output);
      if (whole.uncertain) return { ...result, uncertain: true };
      const { size } = await fs.stat(privateLogFile);
      // A refused file that fits in one part would only be refused again as that
      // part, unless the split isolates a long run (upstream #172, ERR_SANITIZATION).
      const mayIsolateRun = whole.refused === 'ERR_SANITIZATION';
      if (whole.permanent || (size <= partSizeBytes && !mayIsolateRun)) {
        return await fallback();
      }
      const splitStats = {};
      const partPaths = await splitLogIntoLineAlignedParts({ sourcePath: privateLogFile, directory: privateTempDirectory, partSizeBytes, stats: splitStats });
      if (partPaths.length === 1) {
        // Identical bytes to the refused file: nothing new to try.
        return await fallback();
      }
      // Retain the sanitized whole file only when the branch fallback needs it.
      if (!publishToBranch) await fs.rm(privateLogFile, { force: true });
      await log(`  🔁 Uploading the complete log as ${partPaths.length} parts of about ${partSizeBytes >= 1024 * 1024 ? `${Math.round(partSizeBytes / 1024 / 1024)} MB` : `${Math.round(partSizeBytes / 1024)} KB`} each...`);
      if (splitStats.cutLines > 0) {
        await log(`  ✂️  Cut ${splitStats.cutLines} overlong line(s) across parts so every part stays under gh-upload-log's 64 MiB record limit; the parts still concatenate to the exact log`);
      }
      if (splitStats.isolatedRuns > 0) {
        await log(`  ✂️  Cut the log ${splitStats.isolatedRuns} more time(s) to keep long letter/digit runs apart from non-ASCII text, which gh-upload-log's sanitizer refuses together (${GH_UPLOAD_LOG_LONG_RUN_ISSUE_URL}); the parts still concatenate to the exact log`);
      }
      const parts = [];
      for (const [index, partPath] of partPaths.entries()) {
        const partLabel = `part ${index + 1} of ${partPaths.length}`;
        const partArgs = buildGhUploadLogArgs({ logFile: partPath, isPublic, description: sanitizedDescription ? `${sanitizedDescription} (${partLabel})` : partLabel, verbose });
        const partUpload = await runUploadWithRetries({ commandArgs: partArgs, runUpload, sleep, delaysMs: partRetryDelaysMs, label: `log ${partLabel}`, verbose, watch });
        result.attempts += partUpload.attempts;
        if (!partUpload.ok) {
          if (partUpload.uncertain) return { ...result, uncertain: true, failureReason: partLabel + ': ' + partUpload.output };
          result.failureReason = summarizeUploadFailure(partUpload.output);
          await log(`  ⚠️  Uploading the log as parts stopped at ${partLabel}`);
          return await fallback();
        }
        const part = { success: false, ...partUpload.parsed };
        await resolveUploadUrls(part, verbose);
        parts.push(part);
      }
      delete result.failureReason;
      Object.assign(result, { success: true, url: parts[0].url, rawUrl: parts[0].rawUrl, type: parts[0].type, chunks: parts.length, parts });
      await log(`  ✅ Complete log uploaded as ${parts.length} parts`);
    }

    if (verbose) {
      await log(`  ✅ Upload successful: ${result.url}`, { verbose: true });
      await log(`  📊 Type: ${result.type}, Chunks: ${result.chunks}`, { verbose: true });
      if (result.rawUrl !== result.url) {
        await log(`  🔗 Raw URL: ${result.rawUrl}`, { verbose: true });
      }
    }

    return result;
  } catch (error) {
    reportError(error, {
      context: 'upload_log_with_gh_upload_log',
      logFile,
      operation: 'gh_upload_log_command',
    });
    // Issue #2397: name the sanitizer stage/rule that blocked publication.
    // Issue #1212: a full disk while writing the private sanitized copy gets the
    // same actionable advice as the outer handler in lib/github/index.mjs, because this
    // failure reason is what the "Log Upload Failed" comment shows.
    const errorDescription = lib.isENOSPC(error) ? `${describeCredentialSanitizationFailure(error)} (no space left on device for the sanitized log copy; free disk space and retry)` : describeCredentialSanitizationFailure(error);
    await log(`  ❌ Error running gh-upload-log: ${errorDescription}`);
    if (!sanitized) result.sanitizationBlocked = true;
    result.failureReason = result.failureReason || errorDescription;
    return result;
  } finally {
    if (privateTempDirectory) {
      await fs.rm(privateTempDirectory, { recursive: true, force: true }).catch(error => log('⚠️  Could not remove temporary upload directory: ' + sanitizeTerminalText(error.message), { level: 'warning' }));
    }
  }
};

// Export all functions as default object too
export default {
  parseGhUploadLogOutput,
  buildGhUploadLogArgs,
  summarizeUploadFailure,
  detectGhUploadLogSanitizerRefusal,
  splitLogIntoLineAlignedParts,
  uploadLogWithGhUploadLog,
};
