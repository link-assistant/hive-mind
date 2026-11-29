/* eslint-disable no-await-in-loop -- invitations are accepted one at a time so the progress message counts up and GitHub is not flooded */
/**
 * Telegram /accept_invites command implementation
 *
 * This module provides the /accept_invites command functionality for the Telegram bot,
 * allowing users to accept all pending GitHub repository and organization invitations.
 *
 * Features:
 * - Accepts all pending repository invitations
 * - Accepts all pending organization invitations
 * - Groups output by Repositories and Organizations
 * - Provides clickable links to repositories and organizations
 * - Real-time progress updates during processing
 * - Error handling with detailed error messages
 *
 * @see https://docs.github.com/en/rest/collaborators/invitations
 * @see https://docs.github.com/en/rest/orgs/members
 */

import { promisify } from 'util';
import { exec as execCallback } from 'child_process';
import { ghWithRateLimitRetry, isRateLimitError, isReadOnlyGhCommand } from './github-rate-limit.lib.mjs';
import { githubLimits } from './config.lib.mjs';
import { safeReply, safeEditMessageText } from './telegram-safe-reply.lib.mjs';
import { createGitHubLimitStatusReporter } from './telegram-github-limit-status.lib.mjs';

const execRaw = promisify(execCallback);
// Issue #1726: rate-limit safe gh wrapper.
// hive-exec-timeout-ok: every call gets githubLimits.execTimeoutMs unless it passes its own timeout
const exec = (cmd, opts) =>
  ghWithRateLimitRetry(() => execRaw(cmd, { timeout: githubLimits.execTimeoutMs, ...opts }), {
    label: `gh exec (${cmd.split(/\s+/).slice(0, 3).join(' ')})`,
    retryTruncatedReply: isReadOnlyGhCommand(cmd),
  });

/**
 * Escapes special characters in text for Telegram Markdown formatting
 * @param {string} text - The text to escape
 * @returns {string} The escaped text
 */
export function escapeMarkdown(text) {
  return String(text).replace(/[\\_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

/**
 * Build progress message from current state
 * @param {Object} state - Current state object
 * @param {string[]} state.acceptedRepos - List of accepted repo names
 * @param {string[]} state.acceptedOrgs - List of accepted org names
 * @param {string[]} state.errors - List of errors
 * @param {number} state.totalRepos - Total number of repo invitations
 * @param {number} state.totalOrgs - Total number of org invitations
 * @param {number} state.processedRepos - Number of processed repo invitations
 * @param {number} state.processedOrgs - Number of processed org invitations
 * @param {boolean} state.isComplete - Whether processing is complete
 * @returns {string} Formatted message
 */
export function buildProgressMessage(state) {
  const { acceptedRepos, acceptedOrgs, errors, totalRepos, totalOrgs, processedRepos, processedOrgs, isComplete } = state;

  // Calculate totals
  const totalInvitations = totalRepos + totalOrgs; // telegram-markdown-ok: numeric sum, not message text
  const processedTotal = processedRepos + processedOrgs;
  const acceptedTotal = acceptedRepos.length + acceptedOrgs.length;

  // Build header with progress indicator
  let message = isComplete ? '✅ *GitHub Invitations Processed*\n\n' : `🔄 *Processing GitHub Invitations* \\(${processedTotal}/${totalInvitations}\\)\n\n`;

  // Show Repositories section if any
  if (acceptedRepos.length > 0 || (!isComplete && totalRepos > 0)) {
    message += '*Repositories:*\n';
    for (const repoName of acceptedRepos) {
      // Create clickable link: [owner/repo](https://github.com/owner/repo)
      const escapedName = escapeMarkdown(repoName);
      const escapedLink = escapeMarkdown(`https://github.com/${repoName}`);
      message += `  • 📦 [${escapedName}](${escapedLink})\n`;
    }
    // Show pending indicator if still processing repos
    if (!isComplete && processedRepos < totalRepos) {
      const remaining = totalRepos - processedRepos;
      message += `  • _\\.\\.\\. ${remaining} more pending_\n`;
    }
    message += '\n';
  }

  // Show Organizations section if any
  if (acceptedOrgs.length > 0 || (!isComplete && totalOrgs > 0)) {
    message += '*Organizations:*\n';
    for (const orgName of acceptedOrgs) {
      // Create clickable link: [org](https://github.com/org)
      const escapedName = escapeMarkdown(orgName);
      const escapedLink = escapeMarkdown(`https://github.com/${orgName}`);
      message += `  • 🏢 [${escapedName}](${escapedLink})\n`;
    }
    // Show pending indicator if still processing orgs
    if (!isComplete && processedOrgs < totalOrgs) {
      const remaining = totalOrgs - processedOrgs;
      message += `  • _\\.\\.\\. ${remaining} more pending_\n`;
    }
    message += '\n';
  }

  // Show errors if any
  if (errors.length > 0) {
    message += '*Errors:*\n' + errors.map(e => `  • ${escapeMarkdown(e)}`).join('\n') + '\n\n';
  }

  // Show summary
  if (isComplete) {
    if (acceptedTotal === 0 && errors.length === 0) {
      message += 'No pending invitations found\\.';
    } else if (acceptedTotal > 0 && errors.length === 0) {
      message += `\n🎉 Successfully accepted ${acceptedTotal} invitation\\(s\\)\\!`;
    } else if (acceptedTotal > 0 && errors.length > 0) {
      message += `\n⚠️ Accepted ${acceptedTotal} invitation\\(s\\), ${errors.length} error\\(s\\)\\.`;
    }
  }

  return message;
}

/**
 * Registers the /accept_invites command handler with the bot
 * @param {Object} bot - The Telegraf bot instance
 * @param {Object} options - Options object
 * @param {boolean} options.VERBOSE - Whether to enable verbose logging
 * @param {Function} options.isOldMessage - Function to check if message is old
 * @param {Function} options.isForwardedOrReply - Function to check if message is forwarded/reply
 * @param {Function} options.isGroupChat - Function to check if chat is a group
 * @param {Function} options.isChatAuthorized - Function to check if chat is authorized
 * @param {Function} [options.isTopicAuthorized] - Function to check if topic is authorized (issue #1100)
 * @param {Function} [options.buildAuthErrorMessage] - Function to build authorization error message
 * @param {Function} options.addBreadcrumb - Function to add breadcrumbs for monitoring
 * @param {Function} [options.detachHandler] - Wraps the handler registered with the bot; telegram-bot.mjs passes one that runs it outside the update loop.
 */
export function registerAcceptInvitesCommand(bot, options) {
  const { VERBOSE = false, isOldMessage, isForwardedOrReply, isGroupChat, isChatAuthorized, isTopicAuthorized, buildAuthErrorMessage, addBreadcrumb, detachHandler = handler => handler } = options;

  async function handleAcceptInvitesCommand(ctx) {
    VERBOSE && console.log('[VERBOSE] /accept_invites command received');
    await addBreadcrumb({
      category: 'telegram.command',
      message: '/accept_invites command received',
      level: 'info',
      data: { chatId: ctx.chat?.id, chatType: ctx.chat?.type, userId: ctx.from?.id, username: ctx.from?.username },
    });
    if (isOldMessage(ctx) || isForwardedOrReply(ctx)) return;
    if (!isGroupChat(ctx))
      return await ctx.reply('❌ The /accept_invites command only works in group chats. Please add this bot to a group and make it an admin.', {
        reply_to_message_id: ctx.message.message_id,
      });
    const authorize = isTopicAuthorized || (ctx => isChatAuthorized(ctx.chat.id));
    if (!authorize(ctx)) {
      const errMsg = buildAuthErrorMessage ? buildAuthErrorMessage(ctx) : `❌ This chat (ID: ${ctx.chat.id}) is not authorized.`;
      return await ctx.reply(errMsg, { reply_to_message_id: ctx.message.message_id });
    }

    const fetchingMessage = await safeReply(ctx, '🔄 Fetching pending GitHub invitations\\.\\.\\.', {
      reply_to_message_id: ctx.message.message_id,
      parse_mode: 'MarkdownV2',
      verbose: VERBOSE,
    });

    // State for tracking progress
    const state = {
      acceptedRepos: [],
      acceptedOrgs: [],
      errors: [],
      totalRepos: 0,
      totalOrgs: 0,
      processedRepos: 0,
      processedOrgs: 0,
      isComplete: false,
    };

    // Helper to update the message safely
    const updateMessage = async () => {
      try {
        const message = buildProgressMessage(state);
        await safeEditMessageText(ctx.telegram, fetchingMessage.chat.id, fetchingMessage.message_id, undefined, message, { parse_mode: 'MarkdownV2', verbose: VERBOSE });
      } catch (err) {
        // Ignore "message not modified" errors
        if (!err.message?.includes('message is not modified')) {
          VERBOSE && console.log(`[VERBOSE] /accept_invites: Error updating message: ${err.message}`);
        }
      }
    };

    // Issue #4193: a spent GitHub quota is waited out; the status message says so.
    const limitStatus = createGitHubLimitStatusReporter({ ctx, subject: 'GitHub invitations', existingMessage: fetchingMessage, verbose: VERBOSE });
    await limitStatus.run(() => acceptAllInvitations(ctx, fetchingMessage, state, updateMessage));
  }

  // A list that cannot be read (for example, a token without the needed scope)
  // is reported and treated as empty, as before; a rate limit that outlasted
  // every wait fails the command instead of claiming there are no invitations.
  async function listPending(path, label, state) {
    try {
      const { stdout } = await exec(`gh api ${path} --paginate`);
      return JSON.parse(stdout.trim() || '[]');
    } catch (error) {
      if (isRateLimitError(error)) throw error;
      state.errors.push(`${label}: ${error.message}`);
      VERBOSE && console.log(`[VERBOSE] /accept_invites: could not list ${path}: ${error.message}`);
      return [];
    }
  }

  async function acceptAllInvitations(ctx, fetchingMessage, state, updateMessage) {
    try {
      // Fetch repository invitations. Issue #4193: no `2>/dev/null || echo "[]"`:
      // that turned a rate-limit error into "no invitations" instead of a wait.
      const repoInvitations = await listPending('/user/repository_invitations', '📦 repository invitations', state);
      state.totalRepos = repoInvitations.length;
      VERBOSE && console.log(`[VERBOSE] Found ${repoInvitations.length} pending repo invitations`);

      // Fetch organization invitations
      const orgMemberships = await listPending('/user/memberships/orgs', '🏢 organization invitations', state);
      const pendingOrgs = orgMemberships.filter(m => m.state === 'pending');
      state.totalOrgs = pendingOrgs.length;
      VERBOSE && console.log(`[VERBOSE] Found ${pendingOrgs.length} pending org invitations`);

      // Check if there are any invitations
      if (state.totalRepos === 0 && state.totalOrgs === 0) {
        state.isComplete = true;
        await updateMessage();
        return;
      }

      // Update to show we found invitations
      await updateMessage();

      // Accept each repo invitation with progress updates
      for (const inv of repoInvitations) {
        const repoName = inv.repository?.full_name || 'unknown';
        try {
          await exec(`gh api -X PATCH /user/repository_invitations/${inv.id}`);
          state.acceptedRepos.push(repoName);
          VERBOSE && console.log(`[VERBOSE] Accepted repo invitation: ${repoName}`);
        } catch (e) {
          state.errors.push(`📦 ${repoName}: ${e.message}`);
          VERBOSE && console.log(`[VERBOSE] Failed to accept repo invitation ${repoName}: ${e.message}`);
        }
        state.processedRepos++;
        await updateMessage();
      }

      // Accept each org invitation with progress updates
      for (const membership of pendingOrgs) {
        const orgName = membership.organization?.login || 'unknown';
        try {
          await exec(`gh api -X PATCH /user/memberships/orgs/${orgName} -f state=active`);
          state.acceptedOrgs.push(orgName);
          VERBOSE && console.log(`[VERBOSE] Accepted org invitation: ${orgName}`);
        } catch (e) {
          state.errors.push(`🏢 ${orgName}: ${e.message}`);
          VERBOSE && console.log(`[VERBOSE] Failed to accept org invitation ${orgName}: ${e.message}`);
        }
        state.processedOrgs++;
        await updateMessage();
      }

      // Final update
      state.isComplete = true;
      await updateMessage();
    } catch (error) {
      console.error('Error in /accept_invites:', error);
      const escapedError = escapeMarkdown(error.message);
      await safeEditMessageText(ctx.telegram, fetchingMessage.chat.id, fetchingMessage.message_id, undefined, `❌ Error fetching invitations: ${escapedError}\n\nMake sure \`gh\` CLI is installed and authenticated\\.`, { parse_mode: 'MarkdownV2', verbose: VERBOSE });
    }
  }

  bot.command(/^accept[_-]?invites$/i, detachHandler(handleAcceptInvitesCommand));
}
