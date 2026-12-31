/**
 * Telegram /top command implementation
 *
 * This module provides the /top command functionality for the Telegram bot,
 * allowing chat owners to view live system monitor output in an auto-updating message.
 *
 * Features:
 * - Live system monitoring using GNU screen and top command
 * - Auto-updates every 2 seconds
 * - Owner-only access control
 * - Session management per chat
 * - Clean cleanup on stop
 *
 * @experimental This feature is marked as experimental
 */

import { beginProgress, updateProgress } from '../progress.mjs';
import { interruptibleDelay } from '../../runtime/interruptible-sleep.mjs';
import { promisify } from 'util';
import { execFile } from 'node:child_process';
import { open, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { safeEditMessageText } from '../messages/telegram-safe-reply.mjs';
import { isTelegramRateLimitError, TELEGRAM_PRIORITY_LOW, withTelegramRequestPriority } from '../rate-limit.mjs';

const run = promisify(execFile);
const defaultScreen = args => run('screen', args, { timeout: 5000, env: { ...process.env, LC_ALL: 'C' } });
const starting = new Set();
async function screenIdentity(runScreen, name) {
  let result;
  try {
    result = await runScreen(['-ls']);
  } catch (error) {
    if (error.code === 1 && !error.signal && !error.killed && /^No Sockets found /mu.test(error.stdout ?? '')) return null;
    throw error;
  }
  if (typeof result?.stdout !== 'string' || !result.stdout.trim() || result.signal || result.killed || result.error || result.code) throw new Error('Screen lookup failed');
  const ids = Array.from(result.stdout.matchAll(/^\s*(\d+\.([^\s]+))\s+/gmu));
  if (!ids.length) throw new Error('Incomplete screen listing');
  const matches = ids.filter(match => match[2] === name);
  if (matches.length > 1) throw new Error('Ambiguous screen identity');
  return matches[0]?.[1] ?? null;
}
async function outputHandle(chatId, create = false) {
  const file = await open(`/tmp/top-output-${chatId}.txt`, constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_CREAT | constants.O_RDWR : constants.O_RDONLY), 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) throw new Error('Unexpected monitor file');
    if (create) {
      await file.chmod(0o600);
      await file.truncate(0);
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

// Store active top sessions: Map<chatId, { messageId, screenName, intervalId }>
const activeTopSessions = new Map();

/**
 * Captures top output from the file for a given chat
 * @param {number} chatId - The chat ID
 * @returns {Promise<string|null>} The formatted top output or null on error
 */
async function captureTopOutput(chatId) {
  try {
    const file = await outputHandle(chatId);
    const buffer = Buffer.alloc(16384);
    let output;
    try {
      const { bytesRead } = await file.read(buffer);
      output = buffer.toString('utf8', 0, bytesRead);
    } finally {
      await file.close();
    }

    // Format output for Telegram (limit to first 30 lines to fit in message)
    const lines = output.split('\n').slice(0, 30);
    return lines.join('\n');
  } catch {
    console.error('[ERROR] Failed to capture top output.');
    return null;
  }
}

/**
 * Registers the /top command handler with the bot
 * @param {Object} bot - The Telegraf bot instance
 * @param {Object} options - Options object
 * @param {boolean} options.VERBOSE - Whether to enable verbose logging
 * @param {Function} options.isOldMessage - Function to check if message is old
 * @param {Function} options.isForwardedOrReply - Function to check if message is forwarded/reply
 * @param {Function} options.isGroupChat - Function to check if chat is a group
 * @param {Function} options.isChatAuthorized - Function to check if chat is authorized
 * @param {Function} [options.isTopicAuthorized] - Function to check if topic is authorized (issue #1100)
 * @param {Function} [options.buildAuthErrorMessage] - Function to build authorization error message
 */
export function registerTopCommand(bot, options) {
  const { VERBOSE = false, isOldMessage, isForwardedOrReply, isGroupChat, isChatAuthorized, isTopicAuthorized, buildAuthErrorMessage, runScreen = defaultScreen } = options;

  // /top command - show system top output in an auto-updating message (EXPERIMENTAL)
  // Only accessible by chat owner
  // Not documented in /help as requested in issue #500
  bot.command('top', async ctx => {
    if (VERBOSE) {
      console.log('[VERBOSE] /top command received');
    }

    // Ignore messages sent before bot started
    if (isOldMessage(ctx)) {
      if (VERBOSE) {
        console.log('[VERBOSE] /top ignored: old message');
      }
      return;
    }

    // Ignore forwarded or reply messages
    if (isForwardedOrReply(ctx)) {
      if (VERBOSE) {
        console.log('[VERBOSE] /top ignored: forwarded or reply');
      }
      return;
    }

    if (!isGroupChat(ctx)) {
      if (VERBOSE) {
        console.log('[VERBOSE] /top ignored: not a group chat');
      }
      await ctx.reply('❌ The /top command only works in group chats.', {
        reply_to_message_id: ctx.message.message_id,
      });
      return;
    }

    const authorize = isTopicAuthorized || (ctx => isChatAuthorized(ctx.chat.id));
    if (!(await authorize(ctx))) {
      if (VERBOSE) {
        console.log('[VERBOSE] /top ignored: not authorized');
      }
      const errMsg = buildAuthErrorMessage ? buildAuthErrorMessage(ctx) : `❌ This chat (ID: ${ctx.chat.id}) is not authorized.`;
      await ctx.reply(errMsg, {
        reply_to_message_id: ctx.message.message_id,
      });
      return;
    }

    const chatId = ctx.chat.id;
    if (!Number.isSafeInteger(chatId) || !ctx.from?.id) return;

    // Check if user is chat owner
    try {
      const chatMember = await ctx.telegram.getChatMember(chatId, ctx.from.id);
      if (chatMember?.status !== 'creator' || String(chatMember.user?.id) !== String(ctx.from.id)) {
        if (VERBOSE) {
          console.log('[VERBOSE] /top ignored: user is not chat owner');
        }
        await ctx.reply('❌ This command is only available to the chat owner.', {
          reply_to_message_id: ctx.message.message_id,
        });
        return;
      }
    } catch {
      console.error('[ERROR] Failed to check chat member status.');
      await ctx.reply('❌ Failed to verify permissions.', { reply_to_message_id: ctx.message.message_id });
      return;
    }

    if (VERBOSE) {
      console.log('[VERBOSE] /top passed all checks, starting...');
    }

    // Show experimental feature warning
    await beginProgress(ctx, '🧪 *EXPERIMENTAL FEATURE*\n\nThis command is experimental and may have issues. Use with caution.', {
      reply_to_message_id: ctx.message.message_id,
      verbose: VERBOSE,
    });

    // Check if there's already an active top session for this chat
    if (activeTopSessions.has(chatId) || starting.has(chatId)) {
      await ctx.reply('❌ A top session is already running for this chat. Stop it first using the button.', { reply_to_message_id: ctx.message.message_id });
      return;
    }
    starting.add(chatId);
    try {
      const screenName = `top-chat-${chatId}`;
      let screenId = await screenIdentity(runScreen, screenName);
      const initialMessage = await beginProgress(ctx, '🧪 📊 Loading system monitor... (EXPERIMENTAL)', {
        reply_to_message_id: ctx.message.message_id,
        reply_markup: {
          inline_keyboard: [[{ text: '🛑 Stop', callback_data: `stop_top_${chatId}` }]],
        },
      });

      if (!initialMessage?.message_id) return;
      const outputFile = `/tmp/top-output-${chatId}.txt`;
      if (!screenId) {
        await (await outputHandle(chatId, true)).close();
        try {
          await runScreen(['-dmS', screenName, 'bash', '-c', 'trap "exit 0" TERM INT HUP; for ((i=0;i<43200;i++)); do timeout 5 top -b -n 1 > "$1"; sleep 2; done', 'top', outputFile]);
        } catch {
          if (VERBOSE) console.warn('Monitor launch unconfirmed, checking screen');
        }
        await interruptibleDelay(1500);
        screenId = await screenIdentity(runScreen, screenName);
        if (!screenId) throw new Error('Monitor launch unconfirmed');
      }
      // Capture and display first output
      const firstOutput = await captureTopOutput(chatId);
      let lastOutput = null;
      if (firstOutput) {
        try {
          const delivered = await updateProgress(ctx, initialMessage, `\`\`\`\n${firstOutput}\n\`\`\``, {
            reply_markup: {
              inline_keyboard: [[{ text: '🛑 Stop', callback_data: `stop_top_${chatId}` }]],
            },
            verbose: VERBOSE,
          });
          if (delivered) lastOutput = firstOutput;
        } catch {
          console.error('[ERROR] Failed to update message.');
        }
      }

      // Set up periodic update (every 2 seconds)
      // Issue #2571: 30 edits a minute exceed a group's 20 messages per minute, so the
      // refresh runs at low priority: the governor drops the edits that would not fit
      // instead of letting them take the room replies need.

      let refreshing = false;
      const intervalId = setInterval(async () => {
        if (refreshing) return;
        refreshing = true;
        try {
          const output = await captureTopOutput(chatId);
          if (activeTopSessions.get(chatId)?.screenId === screenId && output && output !== lastOutput) {
            try {
              const delivered = await withTelegramRequestPriority(TELEGRAM_PRIORITY_LOW, () =>
                updateProgress(ctx, initialMessage, `\`\`\`\n${output}\n\`\`\``, {
                  reply_markup: {
                    inline_keyboard: [[{ text: '🛑 Stop', callback_data: `stop_top_${chatId}` }]],
                  },
                  verbose: VERBOSE,
                })
              );
              if (delivered) lastOutput = output;
            } catch (error) {
              if (isTelegramRateLimitError(error)) {
                if (VERBOSE) console.log(`[VERBOSE] /top refresh for chat ${chatId} skipped by rate limit`);
              } else if (!error.message?.includes('message is not modified')) {
                // Ignore "message is not modified" errors
                console.error('[ERROR] Failed to update message.');
              }
            }
          }
        } finally {
          refreshing = false;
        }
      }, 2000);

      // Store session info
      activeTopSessions.set(chatId, {
        messageId: initialMessage.message_id,
        screenName,
        screenId,
        intervalId,
      });

      if (VERBOSE) {
        console.log(`[VERBOSE] Top session started for chat ${chatId}`);
      }
    } catch {
      await ctx.reply('❌ Could not verify the monitor. Retry /top to check the existing session.', { reply_to_message_id: ctx.message.message_id });
    } finally {
      starting.delete(chatId);
    }
  });

  // Handle stop button callback
  bot.action(/^stop_top_(.+)$/, async ctx => {
    const chatId = Number(ctx.match[1]);
    if (!Number.isSafeInteger(chatId) || ctx.chat?.id !== chatId || !ctx.from?.id) return ctx.answerCbQuery('Invalid monitor context.');

    if (VERBOSE) {
      console.log(`[VERBOSE] Stop top callback received for chat ${chatId}`);
    }

    // Check if user is chat owner
    try {
      const chatMember = await ctx.telegram.getChatMember(chatId, ctx.from.id);
      if (chatMember?.status !== 'creator' || String(chatMember.user?.id) !== String(ctx.from.id)) {
        await ctx.answerCbQuery('❌ Only the chat owner can stop the top session.');
        return;
      }
    } catch {
      console.error('[ERROR] Failed to check chat member status.');
      await ctx.answerCbQuery('❌ Failed to verify permissions.');
      return;
    }

    const session = activeTopSessions.get(chatId);
    if (!session || session.messageId !== ctx.callbackQuery?.message?.message_id || session.stopping) return ctx.answerCbQuery('❌ No matching active top session found.');
    session.stopping = true;
    try {
      const id = await screenIdentity(runScreen, session.screenName);
      if (id && id !== session.screenId) throw new Error('Screen identity changed');
      if (id) {
        try {
          await runScreen(['-S', id, '-X', 'quit']);
        } catch {
          if (VERBOSE) console.warn('Monitor stop unconfirmed, checking screen');
        }
        if (await screenIdentity(runScreen, session.screenName)) throw new Error('Monitor still running');
      }
      try {
        await unlink(`/tmp/top-output-${chatId}.txt`);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    } catch {
      session.stopping = false;
      return ctx.answerCbQuery('⚠️ Monitor cleanup unconfirmed. Retry Stop.');
    }
    clearInterval(session.intervalId);
    activeTopSessions.delete(chatId);

    // Update the message to show it's stopped
    try {
      await safeEditMessageText(ctx.telegram, chatId, ctx.callbackQuery?.message?.message_id, undefined, '🛑 Top session stopped.', { verbose: VERBOSE });
    } catch {
      console.error('[ERROR] Failed to edit message.');
    }

    await ctx.answerCbQuery('✅ Top session stopped successfully.');

    if (VERBOSE) {
      console.log(`[VERBOSE] Top session stopped for chat ${chatId}`);
    }
  });
}

/**
 * Gets information about active top sessions
 * @returns {Map} Map of active sessions
 */
export function getActiveTopSessions() {
  return activeTopSessions;
}
