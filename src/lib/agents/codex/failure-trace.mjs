import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sanitizeLogFileToFileBounded } from '../../logging/sanitize-worker.mjs';

// The regular stderr log intentionally compacts repeats. Capture the original
// stream separately only for requested attachments. No trace bytes or upload
// error bodies are copied into the normal log.
export function captureFailureTrace({ argv, log, owner, repo, prNumber, tempDir, $, upload = publishTrace, root = tmpdir() }) {
  if (!(argv.attachLogs || argv['attach-logs']) || argv.dryRun) return null;
  let directory,
    file,
    handle,
    failed = false;
  async function write(bytes) {
    if (failed || !bytes?.length) return;
    try {
      if (!handle) {
        directory = await mkdtemp(join(root, 'hive-codex-'));
        file = join(directory, 'codex-trace.log');
        handle = await open(file, 'wx', 0o600);
      }
      await handle.writeFile(bytes);
    } catch {
      failed = true;
    }
  }
  async function close() {
    if (handle) {
      try {
        await handle.close();
      } catch {
        failed = true;
      }
      handle = null;
    }
  }
  async function publish() {
    await close();
    if (!file || failed) {
      await log(failed ? '⚠️ Codex trace capture failed. An incomplete trace was withheld.' : '⚠️ Codex exited without a captured stderr trace.');
      return;
    }
    try {
      const result = await upload({ logFile: file, owner, repo, prNumber, tempDir, $, log, verbose: argv.verbose, sanitize: options => sanitizeLogFileToFileBounded({ ...options, codexTrace: true }) });
      const parts = result?.parts?.length ? result.parts : [result];
      if (result?.success && parts.every(part => part.url)) {
        for (const [index, part] of parts.entries()) await log('Codex failure trace (' + (index + 1) + '/' + parts.length + '): ' + part.url);
        return;
      }
    } catch {
      /* The solver failure is the primary result. */
    }
    await log('⚠️ Codex failure trace publication was not confirmed.');
  }
  async function cleanup() {
    await close();
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => log('⚠️ Could not remove the temporary Codex trace.'));
  }
  return { write, publish, cleanup };
}

async function publishTrace({ owner, repo, prNumber, tempDir, $, log, ...options }) {
  const { uploadLogWithGhUploadLog } = await import('../../github/logs/log-upload.mjs');
  const { currentHost } = await import('../../git-hosting/context.mjs');
  const { isInstallationToken } = await import('../../github/repositories/write-access.mjs');
  const { publishLogToPullRequestBranch } = await import('../../github/logs/log-upload-branch.mjs');
  let isPublic = false;
  if (owner && repo && currentHost().name === 'github') {
    try {
      const visibility = await $({ mirror: false, capture: true, signal: AbortSignal.timeout(15000) })`gh api repos/${owner}/${repo} --jq .visibility`;
      isPublic = visibility.code === 0 && visibility.stdout.toString().trim() === 'public';
    } catch {
      /* Unknown visibility defaults to private. */
    }
  }
  const sessionId = randomUUID();
  return uploadLogWithGhUploadLog({ ...options, isPublic, description: 'Codex failure trace', installationToken: currentHost().name === 'github' && isInstallationToken(), ...(prNumber && tempDir && owner && repo && { publishToBranch: logFile => publishLogToPullRequestBranch({ logFile, repositoryPath: tempDir, owner, repo, prNumber, $, log, sessionId }) }) });
}
