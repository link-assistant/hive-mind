import { ghLogin, ghStatus } from '../../github/auth/commands.mjs';
import { stopRuntimeProbe } from '../../agents/runtime-probe.mjs';
import { spawn } from 'child_process';
import { parseCommandArgs } from '../solve/command.mjs';
import { sanitizeCredentialText } from '../../logging/sanitize/credential-sanitization-core.mjs';

export const AUTH_PROVIDERS = Object.freeze(['gh', 'claude', 'codex', 'antigravity']);

const AUTH_PROVIDER_SET = new Set(AUTH_PROVIDERS);
const AUTH_USAGE = `Usage: /auth --status <${AUTH_PROVIDERS.join('|')}> or /auth --login <${AUTH_PROVIDERS.join('|')}>`;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function trimOutput(text, max = 3500) {
  const value = String(text || '').trim();
  if (value.length <= max) return value;
  return value.slice(0, max) + `\n... truncated ${value.length - max} characters`;
}

function escapeCodeFence(text) {
  return String(text || '').replace(/```/g, '` ` `');
}

function normalizeProvider(provider) {
  const name = String(provider || '')
    .trim()
    .toLowerCase();
  return name === 'agy' ? 'antigravity' : name;
}

function readActionValue(arg) {
  if (arg === '--status') return { action: 'status', provider: null, consumesNext: true };
  if (arg === '--login') return { action: 'login', provider: null, consumesNext: true };
  if (arg.startsWith('--status=')) return { action: 'status', provider: arg.slice('--status='.length), consumesNext: false };
  if (arg.startsWith('--login=')) return { action: 'login', provider: arg.slice('--login='.length), consumesNext: false };
  return null;
}

export function parseAuthRequest(text) {
  const args = parseCommandArgs(text || '');
  let action = null;
  let provider = null;

  for (let i = 0; i < args.length; i++) {
    const parsed = readActionValue(args[i]);
    if (!parsed) {
      return { action: null, provider: null, error: `Unsupported /auth argument: ${args[i]}\n\n${AUTH_USAGE}` };
    }
    if (action) {
      return { action: null, provider: null, error: `Use exactly one of --status or --login.\n\n${AUTH_USAGE}` };
    }
    action = parsed.action;
    provider = normalizeProvider(parsed.provider);
    if (parsed.consumesNext) {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        return { action: null, provider: null, error: AUTH_USAGE };
      }
      provider = normalizeProvider(next);
      i++;
    }
  }

  if (!action || !provider) {
    return { action: null, provider: null, error: AUTH_USAGE };
  }
  if (!AUTH_PROVIDER_SET.has(provider)) {
    return { action, provider: null, error: `Unsupported auth provider: ${provider}\n\n${AUTH_USAGE}` };
  }

  return { action, provider, error: null };
}

export function buildAuthCommand(action, provider) {
  if (action === 'status') {
    if (provider === 'gh') return ghStatus();
    if (provider === 'claude') return { command: 'claude', args: ['auth', 'status'] };
    if (provider === 'codex') return { command: 'codex', args: ['login', 'status'] };
    if (provider === 'antigravity') return { command: process.env.ANTIGRAVITY_PATH || 'agy', args: ['usage'] };
  }
  if (action === 'login') {
    if (provider === 'gh') return ghLogin();
    if (provider === 'claude') return { command: 'claude', args: ['auth', 'login', '--claudeai'] };
    if (provider === 'codex') return { command: 'codex', args: ['login', '--device-auth'] };
  }
  throw new Error(`Unsupported auth command: ${action} ${provider}`);
}

/**
 * Strip terminal escapes and mask credentials in `gh`/`claude`/`codex` auth
 * output before it is sent to Telegram. Issues #3739/#3740: the credential
 * rules are the shared @link-foundation/sensitive-data-sanitizer engine (the
 * same as every other publication path, including the values of credential
 * environment variables); device codes and login URLs stay readable.
 */
export function redactAuthOutput(output) {
  return sanitizeCredentialText(String(output || '').replace(ANSI_RE, ''));
}

function collectAuthOutput(result) {
  return redactAuthOutput([result?.stdout, result?.stderr].filter(Boolean).join('\n'));
}

export function extractAuthStartDetails(output) {
  const text = redactAuthOutput(output);
  const urls = [...new Set([...text.matchAll(/https?:\/\/[^\s<>)"']+/g)].map(match => match[0].replace(/[.,;:!?]+$/, '')))];

  const codePatterns = [/\bone-time code\s*[:=]\s*([A-Z0-9][A-Z0-9-]{3,})/i, /\b(?:user code|verification code|code)\s*[:=]\s*([A-Z0-9][A-Z0-9-]{3,})/i, /\b([A-Z0-9]{4,}-[A-Z0-9-]{4,})\b/];
  let code = null;
  for (const pattern of codePatterns) {
    const match = text.match(pattern);
    if (match) {
      code = match[1].toUpperCase();
      break;
    }
  }

  return { urls, code };
}

export function formatAuthStatusMessage(provider, result) {
  const code = result?.code;
  const ok = code === 0 && !result.signal && !result.error && !result.timedOut && !result.truncated && !result.cancelled;
  const output = trimOutput(collectAuthOutput(result)) || '(no output)';
  return `${ok ? 'OK' : 'ERROR'} *${provider} auth status*\n\nExit code: ${code ?? 'unknown'}\n\n\`\`\`\n${escapeCodeFence(output)}\n\`\`\``;
}

export function formatAuthLoginMessage(provider, result) {
  const output = collectAuthOutput(result);
  const details = extractAuthStartDetails(output);
  const captured = Boolean(details.urls.length || details.code);
  const lines = [captured ? `*${provider} auth login started*` : `*${provider} auth login unconfirmed*`];
  if (result?.error || result?.timedOut || result?.truncated) lines.push('The login command did not finish normally. Check provider status before retrying.');

  if (details.urls.length > 0) {
    lines.push('', 'Open this URL:');
    for (const url of details.urls) lines.push(url);
  }
  if (details.code) {
    lines.push('', `Code: \`${details.code}\``);
  }
  if (details.urls.length === 0 && !details.code) {
    const shownOutput = trimOutput(output) || '(no output captured)';
    lines.push('', 'Captured output:', '', '```', escapeCodeFence(shownOutput), '```');
  }
  if (result?.cancelled && captured) {
    lines.push('', 'Status: cancelled locally after capture.');
  } else if (typeof result?.code === 'number') {
    lines.push('', `Status: login command exited with code ${result.code}.`);
  }
  lines.push('', 'Continuation by replying with a provider code is not automated yet; this is the first experimental CLI-backed /auth path.');
  return lines.join('\n');
}

export const resolveAllowedAuthChatIds = allowedChats => {
  if (!allowedChats) return [];
  const raw = typeof allowedChats === 'function' ? allowedChats() : allowedChats;
  if (!Array.isArray(raw)) return [];
  return raw.map(value => String(value)).filter(Boolean);
};

export async function isAuthOperator({ telegram, userId, allowedChatIds }) {
  if (!telegram || !userId || !allowedChatIds || allowedChatIds.length === 0) {
    return false;
  }
  for (const chatId of allowedChatIds) {
    if (String(chatId) === String(userId)) return true;
    try {
      // eslint-disable-next-line no-await-in-loop -- stops at the first chat the user owns
      const member = await telegram.getChatMember(chatId, userId);
      if (member?.status === 'creator' && String(member.user?.id) === String(userId)) return true;
    } catch {
      // Try the next configured chat. The bot may no longer be a member.
    }
  }
  return false;
}

export async function runAuthCommand(command, args, options = {}) {
  const { mode = 'status', loginCaptureMs = 15000, statusTimeoutMs = 30000, outputLimit = 20000, env = process.env } = options;
  const grouped = process.platform !== 'win32';
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env, detached: grouped });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const output = { stdout: '', stderr: '' };
  let error = null;
  let captureTimer;
  let truncated = false;
  const reason = await new Promise(resolve => {
    const failed = () => {
      error = 'Auth command or stream failed';
      resolve('failed');
    };
    child.on('error', failed);
    child.once('exit', () => resolve('exit'));
    for (const name of ['stdout', 'stderr']) {
      const stream = child[name];
      stream.on('error', failed);
      stream.setEncoding('utf8');
      stream.on('data', data => {
        if (truncated) return;
        const remaining = outputLimit - output[name].length;
        output[name] += data.slice(0, remaining);
        if (data.length > remaining) {
          truncated = true;
          resolve('overflow');
          return;
        }
        if (mode === 'login') {
          const details = extractAuthStartDetails(output.stdout + '\n' + output.stderr);
          if (details.urls.length || details.code) resolve('captured');
        }
      });
    }
    captureTimer = setTimeout(() => resolve('timeout'), mode === 'login' ? loginCaptureMs : statusTimeoutMs);
  });
  clearTimeout(captureTimer);
  try {
    await stopRuntimeProbe(child, closed, grouped);
  } catch {
    return { ...output, code: null, cancelled: false, error: 'Auth command cleanup unconfirmed' };
  }
  const { code, signal } = await closed;
  return { ...output, code, signal, error, truncated, timedOut: reason === 'timeout', cancelled: reason === 'captured' && Boolean(signal) };
}

export function registerAuthCommand(bot, options = {}) {
  const { VERBOSE = false, isOldMessage, isForwardedOrReply, allowedChats, authEnabled = true, detachHandler = handler => handler } = options;
  const execute = options.runCommand || runAuthCommand;
  const reply = options.safeReply || ((ctx, text, replyOptions) => ctx.reply(text, replyOptions));

  async function handleAuthCommand(ctx) {
    VERBOSE && console.log('[VERBOSE] /auth command received');

    if (isOldMessage && isOldMessage(ctx)) {
      VERBOSE && console.log('[VERBOSE] /auth ignored: old message');
      return;
    }
    if (isForwardedOrReply && isForwardedOrReply(ctx)) {
      VERBOSE && console.log('[VERBOSE] /auth ignored: forwarded or reply');
      return;
    }
    if (!authEnabled) {
      await reply(ctx, 'The /auth command is disabled on this bot instance.', { reply_to_message_id: ctx.message?.message_id });
      return;
    }
    if (!ctx.chat || !ctx.from || !ctx.message) return;
    if (ctx.chat.type !== 'private') {
      await reply(ctx, 'The /auth command is only available in private messages.', { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const allowedChatIds = resolveAllowedAuthChatIds(allowedChats);
    if (allowedChatIds.length === 0) {
      await reply(ctx, 'The /auth command is disabled because TELEGRAM_ALLOWED_CHATS is not configured.', { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const authorized = await isAuthOperator({ telegram: ctx.telegram, userId: ctx.from.id, allowedChatIds });
    if (!authorized) {
      VERBOSE && console.log(`[VERBOSE] /auth denied: user ${ctx.from.id} is not creator of any allowed chat`);
      await reply(ctx, 'The /auth command is only available to owners of allowlisted chats.', { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const request = parseAuthRequest(ctx.message.text || '');
    if (request.error) {
      await reply(ctx, request.error, { reply_to_message_id: ctx.message.message_id });
      return;
    }
    if (request.action === 'login' && request.provider === 'antigravity') {
      await reply(ctx, 'Sign in to Antigravity from a terminal on the worker. Run `hive-manager auth antigravity` locally or `hive-manager deploy --tty auth antigravity` for a managed container.', { parse_mode: 'Markdown', reply_to_message_id: ctx.message.message_id });
      return;
    }

    const { command, args } = buildAuthCommand(request.action, request.provider);
    let result;
    try {
      result = await execute(command, args, { mode: request.action, provider: request.provider });
    } catch {
      await reply(ctx, `Failed to run ${request.provider} auth ${request.action}.`, { reply_to_message_id: ctx.message.message_id });
      return;
    }

    const message = request.action === 'status' ? formatAuthStatusMessage(request.provider, result) : formatAuthLoginMessage(request.provider, result);
    await reply(ctx, message, { parse_mode: 'Markdown', reply_to_message_id: ctx.message.message_id });
  }

  // Issue #3206: the login command runs for seconds; telegram-bot.mjs runs it outside the update loop.
  bot.command('auth', detachHandler(handleAuthCommand));
  return { handleAuthCommand };
}

export default {
  AUTH_PROVIDERS,
  buildAuthCommand,
  extractAuthStartDetails,
  formatAuthLoginMessage,
  formatAuthStatusMessage,
  isAuthOperator,
  parseAuthRequest,
  redactAuthOutput,
  registerAuthCommand,
  resolveAllowedAuthChatIds,
  runAuthCommand,
};
