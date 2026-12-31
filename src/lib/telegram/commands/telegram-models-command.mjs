import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';
/**
 * Telegram /models command implementation (issue #2202, R5).
 *
 * Shows the merged model catalogue for a tool: what this installation ships,
 * what the live sources are serving right now, and which of the two a given
 * model is in. Every source it reads is a listing endpoint that cannot bill a
 * token (R7), and the answer is cached for an hour (R9), so asking often is
 * free.
 *
 * Usage in chat:
 *   /models                       -> the default tool (codex)
 *   /models --tool codex          -> one specific tool
 *   /models --all                 -> every tool, one message each
 *   /models --details             -> add context window and pricing (R8)
 *   /models --refresh             -> ignore the cache and re-read the sources
 *   /models --no-update           -> skip the CLI version check (R6)
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2202
 */

import { DEFAULT_TOOL } from '../../agents/default-tool.mjs';
import { ensureAgenticCliFreshness, describeFreshnessResult } from '../../agents/cli/agentic-cli-freshness.mjs';
import { MODEL_CATALOGUE_TOOLS, getMergedModelCatalogue } from '../../models/catalogue.mjs';
import { formatModelCatalogueTelegram } from '../../models/catalogue-render.mjs';
import { safeReply as defaultSafeReply } from '../messages/telegram-safe-reply.mjs';
import { parseCommandArgs } from '../solve/command.mjs';

const GROUP_ONLY_MESSAGE = '❌ The /models command only works in group chats. Please add this bot to a group and make it an admin.';

/** The tool answered when the operator names none — the one Hive Mind drives by default. */
export const DEFAULT_MODELS_COMMAND_TOOL = DEFAULT_TOOL;

/**
 * Parse the argument tail of a `/models` message.
 *
 * Deliberately forgiving: a chat is not a shell, so `--tool codex`,
 * `--tool=codex`, and a bare `codex` all mean the same thing. Anything it
 * cannot make sense of comes back as `error` so the handler can say so instead
 * of silently answering a different question.
 */
export const parseModelsCommandArgs = (text = '') => {
  const result = { tools: [], all: false, refresh: false, details: false, update: true, error: null };
  const tokens = parseCommandArgs(String(text));

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const lower = token.toLowerCase();
    if (lower === '--all' || lower === 'all') {
      result.all = true;
      continue;
    }
    if (lower === '--refresh' || lower === 'refresh') {
      result.refresh = true;
      continue;
    }
    if (lower === '--details' || lower === '--detail' || lower === 'details') {
      result.details = true;
      continue;
    }
    if (lower === '--no-update' || lower === '--no-tool-update') {
      result.update = false;
      continue;
    }
    let value;
    if (lower.startsWith('--tool=')) value = lower.slice('--tool='.length);
    else if (lower === '--tool' || lower === '-t') value = (tokens[++index] ?? '').toLowerCase();
    else if (!lower.startsWith('-')) value = lower;
    else {
      result.error = `Unknown option: ${token}`;
      return result;
    }

    for (const entry of value.split(',').filter(Boolean)) {
      if (!MODEL_CATALOGUE_TOOLS.includes(entry)) {
        result.error = `Unknown tool: ${entry}. Known tools: ${MODEL_CATALOGUE_TOOLS.join(', ')}`;
        return result;
      }
      if (!result.tools.includes(entry)) result.tools.push(entry);
    }
  }

  if (result.all) result.tools = [...MODEL_CATALOGUE_TOOLS];
  if (result.tools.length === 0) result.tools = [DEFAULT_MODELS_COMMAND_TOOL];
  return result;
};

/**
 * Registers the /models command handler with the bot.
 *
 * @param {Object} bot Telegraf bot instance
 * @param {Object} options the shared command options every telegram command takes
 * @returns {{ handleModelsCommand: Function }} the handler, for the text fallback
 */
export function registerModelsCommand(bot, options = {}) {
  const { VERBOSE = false, isOldMessage, isForwardedOrReply, isGroupChat, isChatAuthorized, isTopicAuthorized, buildAuthErrorMessage, addBreadcrumb, safeReply, loadCatalogue = getMergedModelCatalogue, freshness = ensureAgenticCliFreshness, env = process.env, detachHandler = handler => handler } = options;

  async function handleModelsCommand(ctx) {
    VERBOSE && console.log('[VERBOSE] /models command received');

    if (addBreadcrumb) {
      await addBreadcrumb({
        category: 'telegram.command',
        message: '/models command received',
        level: 'info',
        data: { chatId: ctx.chat?.id, chatType: ctx.chat?.type, userId: ctx.from?.id, username: ctx.from?.username },
      });
    }

    const reply = (text, replyOptions = {}) => (safeReply || defaultSafeReply)(ctx, text, { reply_to_message_id: ctx.message?.message_id, ...replyOptions });

    if (isOldMessage?.(ctx)) {
      VERBOSE && console.log('[VERBOSE] /models ignored: old message');
      return;
    }
    if (isForwardedOrReply?.(ctx)) {
      VERBOSE && console.log('[VERBOSE] /models ignored: forwarded or reply');
      return;
    }
    if (isGroupChat && !(await isGroupChat(ctx))) {
      VERBOSE && console.log('[VERBOSE] /models ignored: not a group chat');
      await reply(GROUP_ONLY_MESSAGE);
      return;
    }
    const authorize = isTopicAuthorized || (isChatAuthorized ? context => isChatAuthorized(context.chat.id) : () => true);
    if (!(await authorize(ctx))) {
      VERBOSE && console.log('[VERBOSE] /models ignored: not authorized');
      await reply(buildAuthErrorMessage ? buildAuthErrorMessage(ctx) : `❌ This chat (ID: ${ctx.chat.id}) is not authorized.`);
      return;
    }

    const args = parseModelsCommandArgs(ctx.message?.text ?? '');
    if (args.error) {
      await reply(`❌ ${args.error}`);
      return;
    }

    // R6: give the agentic CLIs a chance to update before we describe what they
    // can run. Best-effort — a failed refresh must not cost the operator their
    // answer, so the outcome is reported and then ignored.
    let refreshed;
    try {
      refreshed = await freshness({ tools: args.tools, env, enabled: args.update, verbose: VERBOSE, log: async message => VERBOSE && console.log(`[VERBOSE] /models ${message}`) });
    } catch {
      refreshed = { status: 'error' };
    }
    const freshnessLine = describeFreshnessResult(refreshed) || (refreshed?.status === 'error' ? '⚠️ CLI refresh failed. Showing available models.' : null);
    if (freshnessLine) await reply(freshnessLine);

    for (const tool of args.tools) {
      let message;
      try {
        // eslint-disable-next-line no-await-in-loop -- one catalogue reply per tool, in the order asked
        const merged = await loadCatalogue({ tool, env, refresh: args.refresh });
        message = formatModelCatalogueTelegram(merged, { details: args.details });
      } catch (error) {
        message = `⚠️ Could not build the ${tool} catalogue: ${sanitizeCredentialText(String(error?.message ?? error))}`;
      }
      // eslint-disable-next-line no-await-in-loop -- one catalogue reply per tool, in the order asked
      await reply(message);
    }
  }

  // Issue #3206: refreshing the CLIs can take minutes; telegram-bot.mjs runs it outside the update loop.
  bot.command(/^models$/i, detachHandler(handleModelsCommand));

  return { handleModelsCommand };
}

export default { DEFAULT_MODELS_COMMAND_TOOL, parseModelsCommandArgs, registerModelsCommand };
