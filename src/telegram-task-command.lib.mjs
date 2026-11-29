import { buildUserMention } from './buildUserMention.lib.mjs';
import { validateRuntimeModelName } from './models/index.mjs';
import { getLinoYargsFactory } from './cli-arguments.lib.mjs';
import { getModelFromArgs } from './model-args.lib.mjs';
import { createYargsConfig as createTaskYargsConfig } from './task.config.lib.mjs';
import { createCiCdIssue } from './fix.ci-cd-issue.lib.mjs';
import { createUpdateDependenciesIssue } from './fix.update-dependencies-issue.lib.mjs';
import { resolveFixDependencyReporting } from './fix.report-dependencies.lib.mjs';
import { FIX_DEPENDABOT_WAIT_DEFAULT_TIMEOUT_MINUTES, FIX_MODE_CI_CD, FIX_MODE_UPDATE_ALL_DEPENDENCIES, parseFixRepository } from './fix.args.lib.mjs';
import { createTaskIssue, parseTaskIssueCreationInput, resolveTaskIssueCreationInput } from './task.issue-creation.lib.mjs';
import { parseTaskIssueUrl } from './task.split.lib.mjs';
import { escapeMarkdown, escapeMarkdownKeepingCodeSpans } from './telegram-markdown.lib.mjs';
import { formatInputLocationMarkdown } from './input-diagnostics.lib.mjs';
import { parseTelegramCommandPrefix } from './telegram-command-text.lib.mjs';
import { extractIsolationFromArgs, isValidPerCommandIsolation } from './telegram-isolation.lib.mjs';
import { moveArgumentToFront, parseArgsWithYargs, parseCommandArgs } from './telegram-solve-command.lib.mjs';
import { formatStartingWorkSessionMessage } from './work-session-formatting.lib.mjs';
import { createGitHubLimitStatusReporter } from './telegram-github-limit-status.lib.mjs';

/** Issue #2326: show the offending URL part under a caret in a monospace block. */
export function formatTaskUrlError(parsedIssue, url) {
  const { reason, parsed } = parsedIssue;
  if (!reason || !parsed?.inputLocation) return `❌ ${escapeMarkdown(parsedIssue.error || 'Invalid GitHub issue URL')}`;
  return `❌ ${escapeMarkdown(reason)}\n\n${formatInputLocationMarkdown(url, parsed.inputLocation)}${parsed.suggestion ? `\n\n💡 Did you mean \`${parsed.suggestion}\`?` : ''}`;
}

export const TASK_COMMAND_NAMES = Object.freeze(['task', 'split']);

export function getTaskCommandNameFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const firstLine = text.split('\n')[0].trim();
  const command = parseTelegramCommandPrefix(firstLine)?.command || null;
  return TASK_COMMAND_NAMES.includes(command) ? command : null;
}

export function hasTaskSplitFlag(args) {
  return args.includes('--split') || args.some(arg => arg.startsWith('--split='));
}

export function hasTaskCiCdFlag(args) {
  return args.includes('--ci-cd');
}

/**
 * `/task` modes that generate an issue from a repository instead of from the
 * message text. `/fix` runs the same generators and then starts `/solve`;
 * `/task` stops after the issue so a human can decide when to solve it.
 */
export const TASK_GENERATED_ISSUE_MODES = Object.freeze([
  Object.freeze({
    mode: FIX_MODE_CI_CD,
    flag: '--ci-cd',
    // "Collecting <context> context and creating a GitHub issue in <repo>..."
    context: 'CI/CD',
    followUp: '/solve --development-log --deep-analysis --auto-merge',
    followUpDescription: 'the full CI/CD remediation workflow',
  }),
  Object.freeze({
    mode: FIX_MODE_UPDATE_ALL_DEPENDENCIES,
    flag: '--update-all-dependencies',
    context: 'dependency',
    followUp: '/solve --development-log --deep-analysis --auto-merge --update-all-dependencies',
    followUpDescription: 'the full dependency update workflow',
  }),
]);

export function hasTaskUpdateAllDependenciesFlag(args) {
  return args.includes('--update-all-dependencies');
}

/**
 * The generated-issue mode requested by a `/task` invocation, or `null` when
 * the command creates an issue from the message text as usual.
 */
export function findTaskGeneratedIssueMode(args, commandName = 'task') {
  if (commandName !== 'task') return null;
  return TASK_GENERATED_ISSUE_MODES.find(mode => args.includes(mode.flag)) || null;
}

export function applyTaskCommandDefaults(args, commandName = 'task') {
  if (commandName !== 'split') return args;
  const hasSplit = args.includes('--split') || args.some(arg => arg.startsWith('--split='));
  return hasSplit ? args : [...args, '--split'];
}

export function findTaskIssueUrl(args) {
  return args.find(arg => !arg.startsWith('-') && parseTaskIssueUrl(arg).valid) || null;
}

export function getTaskToolFromArgs(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tool' && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith('--tool=')) return args[i].substring('--tool='.length);
  }
  return 'claude';
}

async function validateTaskModel(args) {
  const model = getModelFromArgs(args);
  if (!model) return null;
  const useRouter = args.some(arg => arg === '--use-router' || arg === '--use-router=true');
  const validation = await validateRuntimeModelName(model, getTaskToolFromArgs(args), { useRouter });
  return validation.valid ? null : validation.message;
}

export function buildTaskCommandArgs(text) {
  const commandName = getTaskCommandNameFromText(text) || 'task';
  const args = applyTaskCommandDefaults(parseCommandArgs(text), commandName);
  const issueUrl = findTaskIssueUrl(args);
  return {
    args: issueUrl ? moveArgumentToFront(args, issueUrl) : args,
    issueUrl,
  };
}

/**
 * Arguments of a `/task` invocation that names a repository rather than an
 * issue (`--ci-cd`, `--update-all-dependencies`).
 */
export function buildTaskRepositoryCommandArgs(text) {
  const args = parseCommandArgs(text);
  const repositoryRaw = args.find(arg => !arg.startsWith('-') && parseFixRepository(arg)) || null;
  return {
    args,
    repositoryRaw,
    repository: repositoryRaw ? parseFixRepository(repositoryRaw) : null,
  };
}

/** Whether `/task --update-all-dependencies` merges open Dependabot pull requests first (issue #3413). */
export function resolveMergeDependabotPrs(args = []) {
  const last = [...args].reverse().find(arg => arg === '--merge-dependabot-prs' || arg === '--no-merge-dependabot-prs');
  return last !== '--no-merge-dependabot-prs';
}

/**
 * `--dependabot-wait-timeout <minutes>` of `/task --update-all-dependencies`
 * in milliseconds (issue #4061); the last valid value wins, the default
 * otherwise.
 */
export function resolveDependabotWaitTimeoutMs(args = []) {
  let minutes = FIX_DEPENDABOT_WAIT_DEFAULT_TIMEOUT_MINUTES;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg !== '--dependabot-wait-timeout' && !arg.startsWith('--dependabot-wait-timeout=')) continue;
    const value = String(arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (args[index + 1] ?? '')).trim();
    if (/^\d+(?:\.\d+)?$/.test(value)) minutes = Number(value);
  }
  return Math.round(minutes * 60 * 1000);
}

/** @deprecated Use {@link buildTaskRepositoryCommandArgs}; kept for callers written before /task gained a second generated-issue mode. */
export const buildTaskCiCdCommandArgs = buildTaskRepositoryCommandArgs;

function getReplyText(message) {
  const reply = message?.reply_to_message;
  if (!reply || reply.forum_topic_created) return '';
  return reply.text || reply.caption || '';
}

function buildTaskIssueCreationUsage(commandDisplay) {
  return [`Usage: ${commandDisplay} <github-repository-url> followed by issue text.`, '', `Or reply to a message containing a repository URL and issue text with \`${commandDisplay}\`.`, '', 'To split an existing issue, use `/split <github-issue-url>` or `/task --split <github-issue-url>`.'].join('\n');
}

async function editTelegramMessage(ctx, message, text) {
  try {
    await ctx.telegram.editMessageText(message.chat.id, message.message_id, undefined, text, { disable_web_page_preview: true });
  } catch (error) {
    console.error(`[telegram-task-command] Failed to edit status message: ${error.message}`);
  }
}

// Issue #378: inject --language LOCALE into spawn args if no language flag is
// already present, so spawned task sessions inherit the user's effective locale.
function injectLanguageIfMissing(args, locale) {
  if (!locale || !args || !Array.isArray(args)) return args;
  const langFlags = new Set(['--language', '--ui-language', '--work-language']);
  for (const arg of args) {
    const flag = arg.startsWith('--') ? arg.split('=')[0] : null;
    if (flag && langFlags.has(flag)) return args;
  }
  return [...args, '--language', locale];
}

export function registerTaskCommands(bot, options) {
  const { VERBOSE, taskEnabled, addBreadcrumb, isOldMessage, isForwarded, isGroupChat, isTopicAuthorized, buildAuthErrorMessage, isChatStopped, getStoppedChatRejectMessage, safeReply, executeAndUpdateMessage, createTaskIssue: createTaskIssueFn = createTaskIssue, createCiCdIssue: createCiCdIssueFn = createCiCdIssue, createUpdateDependenciesIssue: createUpdateDependenciesIssueFn = createUpdateDependenciesIssue, resolveLocale = null, detachHandler = handler => handler } = options;

  async function handleTaskCommand(ctx) {
    const commandName = getTaskCommandNameFromText(ctx.message?.text) || 'task';
    const commandDisplay = `/${commandName}`;
    VERBOSE && console.log(`[VERBOSE] ${commandDisplay} command received`);

    await addBreadcrumb({
      category: 'telegram.command',
      message: `${commandDisplay} command received`,
      level: 'info',
      data: { chatId: ctx.chat?.id, chatType: ctx.chat?.type, userId: ctx.from?.id, username: ctx.from?.username },
    });

    if (!taskEnabled) {
      await ctx.reply('❌ The task command is disabled on this bot instance.');
      return;
    }
    if (isOldMessage(ctx)) return;
    // Issue #1922: a forwarded /task command must never be re-executed. Replies
    // are still allowed because /task uses them for issue creation, so we use the
    // forwarded-only filter instead of isForwardedOrReply.
    if (isForwarded && isForwarded(ctx)) {
      VERBOSE && console.log(`[VERBOSE] ${commandDisplay} ignored: forwarded message`);
      return;
    }
    if (!isGroupChat(ctx)) {
      await ctx.reply(`❌ The ${commandDisplay} command only works in group chats. Please add this bot to a group and make it an admin.`, { reply_to_message_id: ctx.message.message_id });
      return;
    }
    if (!isTopicAuthorized(ctx)) {
      await ctx.reply(buildAuthErrorMessage(ctx), { reply_to_message_id: ctx.message.message_id });
      return;
    }
    if (isChatStopped(ctx.chat.id)) {
      await safeReply(ctx, getStoppedChatRejectMessage(ctx.chat.id, 'Task'), { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const parsedArgs = parseCommandArgs(ctx.message.text);
    const splitMode = commandName === 'split' || hasTaskSplitFlag(parsedArgs);
    const generatedIssueMode = findTaskGeneratedIssueMode(parsedArgs, commandName);

    if (splitMode && generatedIssueMode) {
      await safeReply(ctx, `❌ \`${generatedIssueMode.flag}\` and \`--split\` cannot be used together.`, { reply_to_message_id: ctx.message.message_id });
      return;
    }

    if (generatedIssueMode) {
      const built = buildTaskRepositoryCommandArgs(ctx.message.text);
      if (!built.repository) {
        await safeReply(ctx, `❌ Missing GitHub repository URL. Usage: \`${commandDisplay} ${generatedIssueMode.flag} <github-repository-url>\`\n\nExample: \`${commandDisplay} ${generatedIssueMode.flag} https://github.com/owner/repo\``, { reply_to_message_id: ctx.message.message_id });
        return;
      }

      const createIssueFn = generatedIssueMode.mode === FIX_MODE_CI_CD ? createCiCdIssueFn : createUpdateDependenciesIssueFn;
      const statusMessage = await ctx.reply(`Collecting ${generatedIssueMode.context} context and creating a GitHub issue in ${built.repository.fullName}...`, {
        reply_to_message_id: ctx.message.message_id,
        disable_web_page_preview: true,
      });

      try {
        // Issue #3413: like /fix, merge the open Dependabot pull requests first
        // unless the last of --merge-dependabot-prs/--no-merge-dependabot-prs opts out.
        const reportingOptions = generatedIssueMode.mode === FIX_MODE_UPDATE_ALL_DEPENDENCIES ? { reportDependenciesIssues: resolveFixDependencyReporting(built.args), mergeDependabotPrs: resolveMergeDependabotPrs(built.args), dependabotWaitTimeoutMs: resolveDependabotWaitTimeoutMs(built.args) } : {};
        // Issue #4193: a wait for GitHub API limits shows in the status message.
        const limitStatus = createGitHubLimitStatusReporter({ ctx, subject: built.repository.fullName, existingMessage: statusMessage, locale: resolveLocale?.(ctx) ?? null, verbose: VERBOSE });
        const createdIssue = await limitStatus.run(() =>
          createIssueFn({
            repository: built.repository,
            ...reportingOptions,
            log: message => VERBOSE && console.log(`[VERBOSE] ${message}`),
          })
        );
        const followUp = `${generatedIssueMode.followUp}${reportingOptions.reportDependenciesIssues === false ? ' --no-report-dependencies-issues' : ''}`;
        await editTelegramMessage(ctx, statusMessage, `${createdIssue.reused ? 'Reused open GitHub issue' : 'Created GitHub issue'}:\n${createdIssue.url}\n\nReply to this message with ${followUp} to continue ${generatedIssueMode.followUpDescription}.`);
      } catch (error) {
        await editTelegramMessage(ctx, statusMessage, `Error creating ${generatedIssueMode.context} issue:\n${error.message || String(error)}`);
      }
      return;
    }

    if (!splitMode) {
      const replyText = getReplyText(ctx.message);
      const creationInput = resolveTaskIssueCreationInput({
        commandText: ctx.message.text,
        replyText,
      });
      VERBOSE && console.log(`[VERBOSE] ${commandDisplay} issue creation: isReply=${Boolean(replyText)} replyChars=${replyText.length} resolvedChars=${creationInput.length}`);
      const creation = parseTaskIssueCreationInput(creationInput);

      if (!creation.valid) {
        await safeReply(ctx, `❌ ${escapeMarkdown(creation.error)}\n\n${buildTaskIssueCreationUsage(commandDisplay)}`, { reply_to_message_id: ctx.message.message_id });
        return;
      }

      const statusMessage = await ctx.reply(`Creating GitHub issue in ${creation.repository.fullName}...`, {
        reply_to_message_id: ctx.message.message_id,
        disable_web_page_preview: true,
      });

      try {
        // Issue #4193: a wait for GitHub API limits shows in the status message.
        const limitStatus = createGitHubLimitStatusReporter({ ctx, subject: creation.repository.fullName, existingMessage: statusMessage, locale: resolveLocale?.(ctx) ?? null, verbose: VERBOSE });
        const createdIssue = await limitStatus.run(() =>
          createTaskIssueFn({
            repository: creation.repository,
            title: creation.title,
            body: creation.issueText,
          })
        );
        await editTelegramMessage(ctx, statusMessage, `Created GitHub issue:\n${createdIssue.url}\n\nReply to this message with /solve to start a solution.`);
      } catch (error) {
        await editTelegramMessage(ctx, statusMessage, `Error creating GitHub issue:\n${error.message || String(error)}`);
      }
      return;
    }

    const built = buildTaskCommandArgs(ctx.message.text);
    if (!built.issueUrl) {
      await safeReply(ctx, `❌ Missing GitHub issue URL. Usage: \`${commandDisplay} <github-issue-url> [options]\`\n\nExample: \`${commandDisplay} https://github.com/owner/repo/issues/123\``, { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const parsedIssue = parseTaskIssueUrl(built.issueUrl);
    if (!parsedIssue.valid) {
      await safeReply(ctx, formatTaskUrlError(parsedIssue, built.issueUrl), { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const { backend: perCommandIsolation, filteredArgs } = extractIsolationFromArgs(built.args);
    if (perCommandIsolation && !isValidPerCommandIsolation(perCommandIsolation)) {
      await safeReply(ctx, `❌ Invalid --isolation value '${escapeMarkdown(perCommandIsolation)}'. Must be: screen, tmux, or docker`, { reply_to_message_id: ctx.message.message_id });
      return;
    }

    try {
      await parseArgsWithYargs(filteredArgs, getLinoYargsFactory(), createTaskYargsConfig);
    } catch (error) {
      await safeReply(ctx, `❌ Invalid options: ${escapeMarkdownKeepingCodeSpans(error.message || String(error))}\n\nUse /help to see available options`, { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const modelError = await validateTaskModel(filteredArgs);
    if (modelError) {
      await safeReply(ctx, `❌ ${escapeMarkdown(modelError)}`, { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const requester = buildUserMention({ user: ctx.from, parseMode: 'Markdown' });
    const userOptionsRaw = built.args.slice(1).join(' ');
    let infoBlock = `Requested by: ${requester}\nIssue: ${escapeMarkdown(built.issueUrl)}`;
    if (userOptionsRaw) infoBlock += `\n\n🛠 Options: ${escapeMarkdown(userOptionsRaw)}`;

    const taskUrlContext = { owner: parsedIssue.owner, repo: parsedIssue.repo, number: parsedIssue.number, type: parsedIssue.type, normalized: parsedIssue.normalized || built.issueUrl };
    const startingMessage = await safeReply(ctx, formatStartingWorkSessionMessage({ infoBlock }), { reply_to_message_id: ctx.message.message_id });
    const taskLocale = resolveLocale ? resolveLocale(ctx) : null;
    const argsForExec = injectLanguageIfMissing(filteredArgs, taskLocale);
    await executeAndUpdateMessage(ctx, startingMessage, 'task', argsForExec, infoBlock, perCommandIsolation || null, getTaskToolFromArgs(argsForExec), taskUrlContext);
  }

  bot.command(
    TASK_COMMAND_NAMES.map(command => new RegExp(`^${command}$`, 'i')),
    detachHandler(handleTaskCommand)
  );

  return { handleTaskCommand, TASK_COMMAND_NAMES };
}
