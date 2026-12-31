#!/usr/bin/env node
import { promptText } from '../prompts/prompt-text.mjs';
import { ensureUseM } from '../runtime/modules/use-m-bootstrap.mjs';

/**
 * GitHub error reporter - handles error reporting via GitHub issues and comments
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTarget } from '../git-hosting/context.mjs';
import { confirmedCommand } from '../runtime/exec-receipt.mjs';
import { createInterface } from 'readline';
import { log, cleanErrorMessage, getAbsoluteLogPath } from '../../lib.mjs';
import { reportError, isSentryEnabled } from '../telemetry/sentry.mjs';
import { sanitizeForPublication, writeSanitizedPublicationFile } from '../logging/sanitize/token-sanitization.mjs';
import { sanitizeLogFileToFileBounded } from '../logging/sanitize-worker.mjs';
import { readLogTailText } from '../logging/bounded-read.mjs';

if (typeof globalThis.use === 'undefined') {
  await ensureUseM();
}

const fs = (await use('fs')).promises;
const { $: __rawDollar$ } = await use('command-stream');
const { wrapDollarWithGhRetry } = await import('./rate-limit.mjs');
const { QUIET_PROBE } = await import('../runtime/quiet-probe.mjs'); // issue #2130: keep read-only probe payloads out of the attached log
const $ = wrapDollarWithGhRetry(__rawDollar$);
const GITHUB_ISSUE_BODY_MAX_SIZE = 60000;
const GITHUB_FILE_MAX_SIZE = 10 * 1024 * 1024;

/**
 * Prompt user for confirmation to create GitHub issue
 * @param {string} errorMessage - The error message to display
 * @returns {Promise<boolean>} True if user agrees, false otherwise
 */
export const promptUserForIssueCreation = async errorMessage => {
  return new Promise(resolve => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    console.log('\n❌ An error occurred:');
    console.log(`   ${errorMessage}`);

    if (isSentryEnabled()) {
      console.log('\nSentry is enabled. Delivery has not been verified.');
    }

    rl.question('\n❓ Would you like to create a GitHub issue for this error? (y/n): ', answer => {
      rl.close();
      resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
    });
  });
};

/**
 * Get current GitHub user
 * @returns {Promise<string|null>} GitHub username or null
 */
const getCurrentGitHubUser = async () => {
  try {
    const result = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(60_000) })`gh api user --jq .login`;
    if (confirmedCommand(result)) {
      const user = result.stdout.toString().trim();
      if (/^[a-z0-9-]+(?:\[bot\])?$/i.test(user)) return user;
    }
  } catch (error) {
    reportError(error, {
      context: 'get_github_user',
      operation: 'gh_api_user',
    });
  }
  // Issue #1462: Fallback to gh auth status when gh api user fails
  // This handles OAuth tokens (gho_****) that may lack the 'user' API scope
  try {
    const authResult = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(60_000) })`gh auth status --hostname github.com 2>&1`;
    const output = (authResult.stdout?.toString() || '') + (authResult.stderr?.toString() || '');
    const userMatch = output.match(/Logged in to github\.com account (\S+)/i) || output.match(/Logged in to github\.com as (\S+)/i);
    if (confirmedCommand(authResult) && userMatch) {
      return userMatch[1];
    }
  } catch {
    // The caller reports missing identity and stops before publishing.
  }
  return null;
};

export async function submitReport(title, issueBody, command = $) {
  const issueTitle = await sanitizeForPublication(title);
  return await withReportFile('body.md', async tempBodyFile => {
    const published = await writeSanitizedPublicationFile(tempBodyFile, issueBody);
    const result = await command({ ...QUIET_PROBE, signal: AbortSignal.timeout(60_000) })`gh issue create --repo link-assistant/hive-mind --title ${issueTitle} --body-file ${tempBodyFile} --label bug`;
    const issueUrl = result.stdout?.toString().trim();
    if (!confirmedCommand(result) || !/^https:\/\/github\.com\/link-assistant\/hive-mind\/issues\/[1-9]\d*$/.test(issueUrl)) throw new Error('Issue submission unconfirmed. Inspect recent reports before retrying.');
    const read = await command({ ...QUIET_PROBE, signal: AbortSignal.timeout(60_000) })`gh issue view ${issueUrl} --json url,body,title`;
    const row = confirmedCommand(read) && JSON.parse(read.stdout.toString());
    if (row.url !== issueUrl || row.body?.replaceAll('\r\n', '\n').trim() !== published.replaceAll('\r\n', '\n').trim() || row.title !== issueTitle) throw new Error('Unable to confirm report content. Inspect ' + issueUrl);
    await log('✅ Issue created: ' + issueUrl);
    return issueUrl;
  });
}

async function withReportFile(filename, publish) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'hive-report-'));
  try {
    return await publish(join(directory, filename));
  } finally {
    await fs.rm(directory, { force: true, recursive: true }).catch(error => log('Warning: unable to remove temporary error report (' + error.code + ')'));
  }
}

// Default visibility is secret. The old --secret switch is not a gh flag.
async function createSecretGist(write) {
  try {
    return await withReportFile('hive-mind-error.log', async tempFile => {
      await write(tempFile);
      const result = await $({ ...QUIET_PROBE, signal: AbortSignal.timeout(60_000) })`gh gist create ${tempFile} --public=false --desc "Error log for hive-mind"`;
      const url = result.stdout?.toString().trim();
      if (!confirmedCommand(result) || !/^https:\/\/gist\.github\.com\/[\w-]+\/[a-f\d]+$/i.test(url)) throw new Error('Unconfirmed gist upload');
      return url;
    });
  } catch (error) {
    reportError(error, { context: 'create_secret_gist', operation: 'gh_gist_create' });
    await log('Warning: log upload unconfirmed. Including a bounded excerpt.');
    return null;
  }
}

/**
 * Format a log FILE for an issue body, choosing the attachment method from the
 * file's size before reading any of it (issue #2189).
 *
 * Only the inline branch — by definition below GitHub's 60 kB issue-body limit —
 * ever reads log content, and the truncated fallback reads a bounded tail.
 *
 * @param {string} logFilePath - Path to the log file
 * @returns {Promise<{method: string, content: string}>}
 */
export const formatLogFileForIssue = async logFilePath => {
  const { size } = await fs.stat(logFilePath);

  if (size < GITHUB_ISSUE_BODY_MAX_SIZE) {
    const logContent = await fs.readFile(logFilePath, 'utf8');
    return {
      method: 'inline',
      content: `\`\`\`\n${logContent}\n\`\`\``,
    };
  }

  if (size < GITHUB_FILE_MAX_SIZE) {
    return { method: 'truncated', content: 'Log exceeds inline limit. Final excerpt follows.\n\n```\n' + (await readLogTailText(logFilePath, { maxBytes: 5000, strict: true })) + '\n```' };
  }

  const gistUrl = await createSecretGist(tempFile => sanitizeLogFileToFileBounded({ sourcePath: logFilePath, destPath: tempFile }));
  if (gistUrl) {
    return {
      method: 'gist',
      content: `Log file is too large for inline attachment.\n\n📄 View full log: ${gistUrl}`,
    };
  }

  const tail = await readLogTailText(logFilePath, { maxBytes: 5000, strict: true });
  return {
    method: 'truncated',
    content: `Log file is too large. Showing last 5000 characters:\n\n\`\`\`\n${tail}\n\`\`\``,
  };
};

/**
 * Format log content for issue body
 *
 * Prefer {@link formatLogFileForIssue} when the log is a file on disk: this
 * variant needs the whole log as a string, which is exactly what issue #2189
 * removed from the publication path.
 *
 * @param {string} logContent - Log file content
 * @param {string} _logFilePath - Retained for caller compatibility
 * @returns {Promise<Object>} Object with formatted content and attachment method
 */
export const formatLogForIssue = async (logContent, _logFilePath) => {
  const logSize = Buffer.byteLength(logContent, 'utf8');

  if (logSize < GITHUB_ISSUE_BODY_MAX_SIZE) {
    return {
      method: 'inline',
      content: `\`\`\`\n${logContent}\n\`\`\``,
    };
  }

  if (logSize < GITHUB_FILE_MAX_SIZE) {
    return { method: 'truncated', content: 'Log exceeds inline limit. Final excerpt follows.\n\n```\n' + logContent.slice(-5000) + '\n```' };
  }

  const gistUrl = await createSecretGist(tempFile => writeSanitizedPublicationFile(tempFile, logContent));
  if (gistUrl) {
    return {
      method: 'gist',
      content: `Log file is too large for inline attachment.\n\n📄 View full log: ${gistUrl}`,
    };
  }

  return {
    method: 'truncated',
    content: `Log file is too large. Showing last 5000 characters:\n\n\`\`\`\n${logContent.slice(-5000)}\n\`\`\``,
  };
};

/**
 * Create GitHub issue for error
 * @param {Object} options - Issue creation options
 * @param {Error} options.error - The error object
 * @param {string} options.errorType - Type of error (uncaughtException, unhandledRejection, execution)
 * @param {string} options.logFile - Path to log file
 * @param {Object} options.context - Additional context about the error
 * @returns {Promise<string|null>} Issue URL or null on failure
 */
export const createIssueForError = options => withTarget({ provider: 'github' }, () => publishIssue(options));
async function publishIssue(options) {
  const { error, errorType, logFile, context = {}, autoReport = false } = options;

  try {
    const currentUser = await getCurrentGitHubUser();
    if (!currentUser) {
      await log('⚠️  Could not determine GitHub user. Cannot create error report issue.', { level: 'warning' });
      return null;
    }

    const errorMessage = cleanErrorMessage(error);

    let shouldCreateIssue;
    if (autoReport) {
      // Auto-report mode: skip prompt, automatically create issue
      console.log('\n❌ An error occurred:');
      console.log(`   ${errorMessage}`);
      if (isSentryEnabled()) {
        console.log('\nSentry is enabled. Delivery has not been verified.');
      }
      console.log('\nℹ️  --auto-report-issue enabled: automatically creating GitHub issue...');
      shouldCreateIssue = true;
    } else {
      shouldCreateIssue = await promptUserForIssueCreation(errorMessage);
    }

    if (!shouldCreateIssue) {
      await log('ℹ️  Issue creation cancelled by user');
      return null;
    }

    await log('\n🔄 Creating GitHub issue...');

    const issueTitle = error.message || errorMessage || `${errorType} in hive-mind`;

    let issueBody = '## Error Details\n\n';
    issueBody += `**Type**: ${errorType}\n`;
    issueBody += `**Message**: ${errorMessage}\n\n`;

    if (error.stack) {
      issueBody += `### Stack Trace\n\n\`\`\`\n${error.stack}\n\`\`\`\n\n`;
    }

    if (Object.keys(context).length > 0) {
      issueBody += `### Context\n\n\`\`\`json\n${JSON.stringify(context, null, 2)}\n\`\`\`\n\n`;
    }

    if (logFile) {
      try {
        // Issue #2189: pick the attachment method from the file size first; a
        // log too large for the issue body is never read into memory here.
        const { method, content } = await formatLogFileForIssue(logFile);

        issueBody += `### Log File\n\n${content}\n\n`;
        await log(`📄 Log inclusion method: ${method}`);
      } catch (readError) {
        reportError(readError, {
          context: 'read_log_file',
          operation: 'fs_read_file',
          logFile,
        });
        issueBody += `### Log File\n\nLog unavailable.\n\n`;
      }
    }

    if (autoReport) {
      issueBody += promptText('prompt.templates.github-error-reporter.createIssueForError.instructions');
    }

    issueBody += '---\n';
    issueBody += `*This issue was automatically created by @${currentUser} using hive-mind error reporting*\n`;

    return await submitReport(issueTitle, issueBody);
  } catch (createError) {
    reportError(createError, {
      context: 'create_github_issue',
      operation: 'gh_issue_create',
      originalError: error.message,
    });
    await log(`❌ Error creating issue: ${cleanErrorMessage(createError)}`, { level: 'error' });
    return null;
  }
}

/**
 * Handle error with optional automatic issue creation
 * @param {Object} options - Error handling options
 * @param {Error} options.error - The error object
 * @param {string} options.errorType - Type of error
 * @param {string} options.logFile - Path to log file
 * @param {Object} options.context - Additional context
 * @param {boolean} options.skipPrompt - Skip user prompt (for non-interactive mode)
 * @returns {Promise<string|null>} Issue URL if created, null otherwise
 */
export const handleErrorWithIssueCreation = async options => {
  const { error, errorType, logFile, context = {}, skipPrompt = false, autoReport = false, disableReport = false } = options;

  // --disable-report-issue takes highest precedence
  if (disableReport) {
    await log('ℹ️  Error issue creation is disabled by CLI configuration.');
    return null;
  }

  // --auto-report-issue: create issue automatically without prompting
  if (autoReport) {
    return await createIssueForError({
      error,
      errorType,
      logFile: logFile || (await getAbsoluteLogPath()),
      context,
      autoReport: true,
    });
  }

  if (skipPrompt) {
    return null;
  }

  if (!process.stdin.isTTY) {
    await log('ℹ️  Non-interactive mode detected. Skipping issue creation prompt.');
    return null;
  }

  return await createIssueForError({
    error,
    errorType,
    logFile: logFile || (await getAbsoluteLogPath()),
    context,
  });
};
