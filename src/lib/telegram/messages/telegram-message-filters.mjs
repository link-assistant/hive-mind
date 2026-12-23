/**
 * Message filtering functions for Telegram bot.
 * Extracted from telegram-bot.mjs for testability and reuse.
 *
 * These filters determine whether incoming messages should be processed
 * or silently ignored by the bot's command handlers.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1207
 * @see https://core.telegram.org/bots/features#privacy-mode
 */

import { parseTelegramCommandPrefix } from './telegram-command-text.mjs';

/**
 * Check if a message was sent before the bot started.
 * Prevents processing old/pending messages from before the current bot instance startup.
 *
 * @param {Object} ctx - Telegraf context object
 * @param {number} botStartTime - Unix timestamp (seconds) of when bot started
 * @param {Object} [options] - Options
 * @param {boolean} [options.verbose] - Enable verbose logging
 * @returns {boolean} true if message is old and should be ignored
 */
export function isOldMessage(ctx, botStartTime, options = {}) {
  const messageDate = ctx.message?.date;
  if (!messageDate) {
    return false;
  }
  const isOld = messageDate < botStartTime;
  if (options.verbose && isOld) {
    console.log(`[VERBOSE] isOldMessage: TRUE - message date ${messageDate} < bot start ${botStartTime}`);
  }
  return isOld;
}

/**
 * Check if the chat is a group or supergroup.
 *
 * @param {Object} ctx - Telegraf context object
 * @returns {boolean} true if chat is a group or supergroup
 */
export function isGroupChat(ctx) {
  const chatType = ctx.chat?.type;
  return chatType === 'group' || chatType === 'supergroup';
}

/**
 * Check if a chat ID is in the allowed chats whitelist.
 *
 * @param {number} chatId - The chat ID to check
 * @param {number[]|null} allowedChats - Array of allowed chat IDs, or null for no restrictions
 * @returns {boolean} true if chat is authorized
 */
export function isChatAuthorized(chatId, allowedChats) {
  if (!allowedChats) {
    return true;
  }
  return allowedChats.includes(chatId);
}

/**
 * Check if a message is a forwarded message.
 *
 * Unlike {@link isForwardedOrReply}, this function ONLY detects forwarded
 * messages and intentionally ignores replies. It exists so command handlers
 * that rely on the reply feature (e.g. `/task` issue creation, `/solve` URL
 * extraction) can still reject forwarded commands — which must never be
 * executed again — while continuing to accept genuine user replies.
 *
 * A forwarded command is dangerous because forwarding the bot's own response
 * (or any message that starts with `/task`, `/solve`, ...) would otherwise
 * trigger a brand-new execution that the user never intended.
 *
 * @param {Object} ctx - Telegraf context object
 * @param {Object} [options] - Options
 * @param {boolean} [options.verbose] - Enable verbose logging
 * @returns {boolean} true if message is forwarded (and should be filtered)
 * @see https://github.com/link-assistant/hive-mind/issues/1922
 */
export function isForwarded(ctx, options = {}) {
  const message = ctx.message;
  if (!message) {
    if (options.verbose) {
      console.log('[VERBOSE] isForwarded: No message object');
    }
    return false;
  }

  if (options.verbose) {
    console.log('[VERBOSE] isForwarded: Checking forwarding fields...');
    console.log('[VERBOSE]   message.forward_origin:', JSON.stringify(message.forward_origin));
    console.log('[VERBOSE]   message.forward_origin?.type:', message.forward_origin?.type);
    console.log('[VERBOSE]   message.forward_from:', JSON.stringify(message.forward_from));
    console.log('[VERBOSE]   message.forward_from_chat:', JSON.stringify(message.forward_from_chat));
    console.log('[VERBOSE]   message.forward_from_message_id:', message.forward_from_message_id);
    console.log('[VERBOSE]   message.forward_signature:', message.forward_signature);
    console.log('[VERBOSE]   message.forward_sender_name:', message.forward_sender_name);
    console.log('[VERBOSE]   message.forward_date:', message.forward_date);
  }

  // Check if message is forwarded (has forward_origin field with actual content)
  // Note: We check for .type because Telegram might send empty objects {}
  // which are truthy in JavaScript but don't indicate a forwarded message
  if (message.forward_origin && message.forward_origin.type) {
    if (options.verbose) {
      console.log('[VERBOSE] isForwarded: TRUE - forward_origin.type exists:', message.forward_origin.type);
    }
    return true;
  }
  // Also check old forwarding API fields for backward compatibility
  if (message.forward_from || message.forward_from_chat || message.forward_from_message_id || message.forward_signature || message.forward_sender_name || message.forward_date) {
    if (options.verbose) {
      console.log('[VERBOSE] isForwarded: TRUE - old forwarding API field detected');
    }
    return true;
  }

  if (options.verbose) {
    console.log('[VERBOSE] isForwarded: FALSE - no forwarding detected');
  }
  return false;
}

/**
 * Check if a message is forwarded or a reply to another user's message.
 *
 * This function distinguishes between:
 * 1. Forwarded messages (should be ignored)
 * 2. User replies to other messages (should be ignored, except for /solve reply feature)
 * 3. Forum topic messages (should NOT be ignored - they have reply_to_message pointing
 *    to the topic's first message with forum_topic_created)
 * 4. Normal messages (should NOT be ignored)
 *
 * @param {Object} ctx - Telegraf context object
 * @param {Object} [options] - Options
 * @param {boolean} [options.verbose] - Enable verbose logging
 * @returns {boolean} true if message is forwarded or a reply (and should be filtered)
 */
export function isForwardedOrReply(ctx, options = {}) {
  const message = ctx.message;
  if (!message) {
    if (options.verbose) {
      console.log('[VERBOSE] isForwardedOrReply: No message object');
    }
    return false;
  }

  if (options.verbose) {
    console.log('[VERBOSE] isForwardedOrReply: Checking message fields...');
    console.log('[VERBOSE]   message.reply_to_message:', JSON.stringify(message.reply_to_message));
    console.log('[VERBOSE]   message.reply_to_message?.message_id:', message.reply_to_message?.message_id);
  }

  // Forwarded messages are handled by the shared isForwarded() filter so the
  // forwarding detection logic lives in exactly one place (issue #1922).
  if (isForwarded(ctx, options)) {
    return true;
  }
  // Check if message is a reply (has reply_to_message field with actual content)
  // Note: We check for .message_id because Telegram might send empty objects {}
  // IMPORTANT: In forum groups, messages in topics have reply_to_message pointing to the topic's
  // first message (with forum_topic_created). These are NOT user replies, just part of the thread.
  // We must exclude these to allow commands in forum topics.
  if (message.reply_to_message && message.reply_to_message.message_id) {
    // If the reply_to_message is a forum topic creation message, this is NOT a user reply
    if (message.reply_to_message.forum_topic_created) {
      if (options.verbose) {
        console.log('[VERBOSE] isForwardedOrReply: FALSE - reply is to forum topic creation, not user reply');
        console.log('[VERBOSE]   Forum topic:', message.reply_to_message.forum_topic_created);
      }
      // This is just a message in a forum topic, not a reply to another user
      // Allow the message to proceed
    } else {
      // This is an actual reply to another user's message
      if (options.verbose) {
        console.log('[VERBOSE] isForwardedOrReply: TRUE - reply_to_message.message_id exists:', message.reply_to_message.message_id);
      }
      return true;
    }
  }

  if (options.verbose) {
    console.log('[VERBOSE] isForwardedOrReply: FALSE - no forwarding or reply detected');
  }
  return false;
}

/**
 * Extract a bot command from message text using text-based pattern matching.
 * This is a fallback for when Telegraf's entity-based bot.command() fails
 * to match due to missing or malformed bot_command entities.
 *
 * @param {string} text - Message text
 * @param {string|null} [botUsername] - Bot's username for @mention validation (case-insensitive)
 * @returns {{ command: string, botMention: string|null } | null} Extracted command info, or null if no command found
 * @see https://github.com/link-assistant/hive-mind/issues/1207
 */
export function extractCommandFromText(text, botUsername = null) {
  const prefix = parseTelegramCommandPrefix(text);
  if (!prefix) return null;

  const { command, botMention } = prefix;

  // If command mentions a specific bot, verify it matches ours
  if (botMention && botUsername) {
    if (botMention.toLowerCase() !== botUsername.toLowerCase()) {
      return null; // Command is for a different bot
    }
  }

  return { command, botMention };
}

/**
 * Whether `text` names the github.com host (`https://github.com/o/r`,
 * `github.com/o/r`, `www.github.com/...`), not merely contains the string, so
 * `evilgithub.com` or `github.com.example` do not pass for a GitHub URL.
 *
 * @param {string} text - A cleaned command argument
 * @returns {boolean}
 */
export function mentionsGitHubHost(text) {
  return /(?:^|[/.@])(?:github\.com|gitlab\.com|bitbucket\.org)(?:[/:?#]|$)/i.test(String(text || ''));
}

/**
 * Extract GitHub issue/PR URL from message text.
 * Validates that message contains exactly one GitHub issue/PR link.
 * Extracted from telegram-bot.mjs to reduce file size (issue #1325).
 *
 * @param {string} text - Message text to search
 * @param {Object} deps - Dependencies for parsing
 * @param {Function} deps.parseGitHubUrl - Function to parse GitHub URLs
 * @param {Function} deps.cleanNonPrintableChars - Function to clean non-printable characters
 * @returns {{ url: string|null, error: string|null, linkCount: number }}
 * @see https://github.com/link-assistant/hive-mind/issues/1325
 */
export function extractGitHubUrl(text, { parseGitHubUrl, cleanNonPrintableChars }) {
  if (!text || typeof text !== 'string') {
    return { url: null, error: null, linkCount: 0 };
  }

  // Establish Unicode whitespace boundaries before cleanup. Some cleanup
  // policies remove C1 controls such as U+0085; cleaning the whole message
  // first would fuse the words on either side into one unrecoverable token.
  const words = text.split(/\p{White_Space}+/u).map(cleanNonPrintableChars);
  const foundUrls = [];

  for (const word of words) {
    // Try to parse as GitHub URL
    const parsed = parseGitHubUrl(word);

    // Accept issue or PR URLs
    if (parsed.valid && (parsed.type === 'issue' || parsed.type === 'pull')) {
      foundUrls.push(parsed.canonical || parsed.normalized);
    }
  }

  // Check if multiple links were found
  if (foundUrls.length === 0) {
    return { url: null, error: null, linkCount: 0 };
  } else if (foundUrls.length === 1) {
    return { url: foundUrls[0], error: null, linkCount: 1 };
  } else {
    return {
      url: null,
      error: `Found ${foundUrls.length} GitHub links in the message. Please reply to a message with only one GitHub issue or PR link.`,
      linkCount: foundUrls.length,
    };
  }
}
