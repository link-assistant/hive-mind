import { beginProgress, updateProgress } from '../progress.mjs';
import { DEFAULT_TOOL } from '../../agents/default-tool.mjs';
import { normalizeThinkLevel } from '../../agents/think-level.mjs';
import { parseOrganizationRepositoryUrl } from '../../github/organize/index.mjs';
import { formatOrganizationSummary, organizeRepository as defaultOrganizeRepository } from '../../organize/index.mjs';
import { parseCommandArgs } from '../solve/command.mjs';
import { safeEditMessageText as defaultSafeEditMessageText, safeReply as defaultSafeReply } from '../messages/telegram-safe-reply.mjs';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { escapeMarkdown } from '../messages/telegram-markdown.mjs';

export const ORGANIZE_COMMAND_NAMES = Object.freeze(['organize']);
const GITHUB_URL_PATTERN = /https?:\/\/(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org)\/[^\s<>()]+/gi;
const activeOrganizationRuns = new Set();

function optionValue(value, name) {
  if (!value?.trim() || value.startsWith('-')) throw new Error(`Option ${name} requires a value`);
  return value;
}

/** Parse only explicit options on line one; remaining text is untrusted notes. */
export function parseOrganizeRequest({ commandText = '', replyText = '' } = {}) {
  try {
    const [firstLine = '', ...noteLines] = String(commandText).split('\n');
    const args = parseCommandArgs(firstLine);
    const candidates = [];
    let dryRun = false;
    let tool = DEFAULT_TOOL;
    let model = null;
    let think = null;

    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === '--dry-run') dryRun = true;
      else if (arg === '--tool') tool = optionValue(args[++index], '--tool');
      else if (arg.startsWith('--tool=')) tool = optionValue(arg.slice('--tool='.length), '--tool');
      else if (arg === '--model') model = optionValue(args[++index], '--model');
      else if (arg.startsWith('--model=')) model = optionValue(arg.slice('--model='.length), '--model');
      else if (arg === '--think') think = normalizeThinkLevel(optionValue(args[++index], '--think'));
      else if (arg.startsWith('--think=')) think = normalizeThinkLevel(optionValue(arg.slice('--think='.length), '--think'));
      else if (GITHUB_URL_PATTERN.test(arg)) candidates.push(arg);
      else if (arg.startsWith('-')) throw new Error(`Unknown option "${arg}"`);
      else throw new Error(`Unexpected argument "${arg}". Put operator instructions on a new line.`);
      GITHUB_URL_PATTERN.lastIndex = 0;
    }

    const reply = String(replyText || '');
    candidates.push(...(reply.match(GITHUB_URL_PATTERN) || []));
    const repositories = candidates.map(parseOrganizationRepositoryUrl);
    const distinct = new Map(repositories.map(repository => [repository.url.toLowerCase(), repository]));
    if (distinct.size === 0) throw new Error('Missing repository URL. Usage: /organize <repository-url> [--dry-run]');
    if (distinct.size > 1) throw new Error('Only one repository may be organized per command');

    const replyNotes = reply.replace(GITHUB_URL_PATTERN, '').trim();
    const operatorInstructions = [...noteLines, replyNotes].filter(Boolean).join('\n').trim();
    return { repository: [...distinct.values()][0], dryRun, tool: tool.toLowerCase(), model, think, operatorInstructions, error: null };
  } catch (error) {
    return { repository: null, dryRun: false, tool: DEFAULT_TOOL, model: null, think: null, operatorInstructions: '', error: error.message };
  }
}

export function registerOrganizeCommand(bot, options) {
  const { VERBOSE = false, organizeEnabled = true, addBreadcrumb = async () => {}, isOldMessage, isForwarded, isGroupChat, isTopicAuthorized, buildAuthErrorMessage, isChatStopped, getStoppedChatRejectMessage, safeReply = defaultSafeReply, safeEditMessageText = async (ctx, message, text, extra) => defaultSafeEditMessageText(ctx.telegram, message.chat.id, message.message_id, undefined, text, { verbose: VERBOSE, ...extra }), organizeRepository = defaultOrganizeRepository, detachHandler = handler => handler } = options;

  async function handleOrganizeCommand(ctx) {
    await addBreadcrumb({
      category: 'telegram.command',
      message: '/organize command received',
      level: 'info',
      data: { chatId: ctx.chat?.id, chatType: ctx.chat?.type, userId: ctx.from?.id, username: ctx.from?.username },
    });
    if (!organizeEnabled) {
      await safeReply(ctx, '❌ The organize command is disabled on this bot instance.');
      return;
    }
    if (isOldMessage(ctx)) return;
    if (isForwarded?.(ctx)) return;
    if (!isGroupChat(ctx)) {
      await safeReply(ctx, '❌ The /organize command only works in group chats. Please add this bot to a group and make it an admin.', { reply_to_message_id: ctx.message.message_id });
      return;
    }
    if (!isTopicAuthorized(ctx)) {
      await safeReply(ctx, buildAuthErrorMessage(ctx), { reply_to_message_id: ctx.message.message_id });
      return;
    }
    if (isChatStopped(ctx.chat.id)) {
      await safeReply(ctx, getStoppedChatRejectMessage(ctx.chat.id, 'Organize'), { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const parsed = parseOrganizeRequest({ commandText: ctx.message.text, replyText: ctx.message.reply_to_message?.text || ctx.message.reply_to_message?.caption || '' });
    if (parsed.error) {
      await safeReply(ctx, `❌ ${escapeMarkdown(parsed.error)}`, { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const repositoryKey = parsed.repository.url.toLowerCase();
    if (activeOrganizationRuns.has(repositoryKey)) {
      await safeReply(ctx, `⏳ An organization run is already active for ${escapeMarkdown(parsed.repository.fullName)}.`, { reply_to_message_id: ctx.message.message_id });
      return;
    }

    activeOrganizationRuns.add(repositoryKey);
    let status;
    const deliver = text => updateProgress(ctx, status, text, {}, { reply: safeReply, edit: (_client, _chat, _id, _inline, body, extra) => safeEditMessageText(ctx, status, body, extra) });
    try {
      status = await beginProgress(ctx, `${parsed.dryRun ? '🔎 Planning organization' : '🗂 Organizing'} ${escapeMarkdown(parsed.repository.fullName)}…`, {}, safeReply);
      const result = await organizeRepository({
        repositoryUrl: parsed.repository.url,
        dryRun: parsed.dryRun,
        operatorInstructions: parsed.operatorInstructions,
        tool: parsed.tool,
        model: parsed.model,
        think: parsed.think,
        requestedBy: { telegramUserId: ctx.from?.id || null, username: ctx.from?.username || null, chatId: ctx.chat?.id || null, topicId: ctx.message?.message_thread_id || null },
        progress: async update => {
          VERBOSE && console.log(`[VERBOSE] /organize: ${update.message}`);
        },
        // PR #4083 feedback: print the full classifier prompts in the bot log (local only, never in the audit or chat).
        log: async message => console.log(await sanitizeForPublication(message)),
      });
      const summary = await formatOrganizationSummary(result);
      await deliver(summary);
    } catch (error) {
      const safeError = await sanitizeForPublication(error?.message || String(error));
      if (status) await deliver(`❌ Organization failed: ${escapeMarkdown(safeError)}`);
      else await safeReply(ctx, `❌ Organization failed: ${escapeMarkdown(safeError)}`, { reply_to_message_id: ctx.message.message_id });
    } finally {
      activeOrganizationRuns.delete(repositoryKey);
    }
  }

  bot.command(/^organize$/i, detachHandler(handleOrganizeCommand));
  return { handleOrganizeCommand, ORGANIZE_COMMAND_NAMES };
}
