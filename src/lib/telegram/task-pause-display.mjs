import { t } from '../i18n/i18n.mjs';
import { safeSendMessage } from './messages/telegram-safe-reply.mjs';
import { editTaskStatus } from './messages/task-status.mjs';
import { escapeMarkdown } from './messages/telegram-markdown.mjs';
import { formatExecutingWorkSessionMessage } from '../logging/work-session-formatting.mjs';
import { formatLivePullRequestMessage } from '../sessions/live-pr-link.mjs';

export async function reportDockerPause({ bot, sessionName, sessionInfo: info, running, verbose, now = Date.now, alertAfterMs = 60 * 60 * 1000, persist }) {
  if (!running || !info.chatId || !bot?.telegram) return;
  const locale = info.locale;
  const state = info.paused ? 'paused' : 'running';
  try {
    if (info.messageId && info.pauseCardState !== state) {
      const taskSession = info.sessionId || sessionName;
      const message = info.paused ? formatExecutingWorkSessionMessage({ sessionName: taskSession, executionUuid: info.executionUuid, isolationBackend: 'docker', infoBlock: info.infoBlock, locale, header: t('telegram.task_state_paused', {}, { locale }) + (info.pausedBy === 'capacity' ? '\n' + escapeMarkdown(info.pauseReason || 'Host pressure') + ' · /limits --detailed' : '') }) : formatLivePullRequestMessage({ sessionName: taskSession, sessionInfo: info });
      const edited = await editTaskStatus(bot.telegram, info.chatId, info.messageId, undefined, message, { message_thread_id: info.messageThreadId, business_connection_id: info.businessConnectionId, parse_mode: 'Markdown', fallbackLocale: locale, verbose }).then(
        () => true,
        error => {
          if (/message is not modified/i.test(error.message)) return true;
          if (verbose) console.log(`[VERBOSE] Could not edit Docker pause card for ${sessionName}: ${error.message}`);
          return false;
        }
      );
      if (edited) {
        info.pauseCardState = state;
        persist();
      }
    }
    const timestamp = now();
    if (info.paused && !info.pauseAlertedAt && timestamp - Date.parse(info.pausedAt) >= alertAfterMs) {
      await safeSendMessage(bot.telegram, info.chatId, t('telegram.task_pause_alert', { session: escapeMarkdown(info.sessionId || sessionName) }, { locale }), { parse_mode: 'Markdown', ...(info.businessConnectionId && { business_connection_id: info.businessConnectionId }), reply_to_message_id: info.messageId ?? undefined, message_thread_id: info.messageThreadId ?? undefined, fallbackLocale: locale });
      info.pauseAlertedAt = new Date(timestamp).toISOString();
      persist();
    }
  } catch (error) {
    if (verbose) console.log(`[VERBOSE] Could not report Docker pause state for ${sessionName}: ${error.message}`);
  }
}
