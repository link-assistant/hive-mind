import { deliveryOutcome } from '../telegram/delivery.mjs';
// Delivery is a separate stream. An API response must never advance worker phase.
export function reportGitHubDelivery(ok, write = console.log, now = Date.now()) {
  try {
    write(`[HIVE-MIND GITHUB] ${new Date(now).toISOString()} ${ok ? 'delivered' : 'unconfirmed'}`);
  } catch {
    // Failure to log a POST must not cause another POST.
  }
}

export function observeDelivery(info, text, persist, now) {
  let changed = false;
  for (const line of String(text || '').split('\n')) {
    const mark = /^(?:\[[^\]]*\] )*\[HIVE-MIND GITHUB\] (\S+) (delivered|unconfirmed)\r?$/.exec(line);
    if (!mark) continue;
    const time = Date.parse(mark[1]);
    if (!Number.isFinite(time) || time > now + 60000 || time <= Date.parse(info.githubDelivery?.at)) continue;
    const at = new Date(time).toISOString();
    info.githubDelivery = { at, state: mark[2], deliveredAt: mark[2] === 'delivered' ? at : info.githubDelivery?.deliveredAt };
    changed = true;
  }
  if (changed) persist();
}

// The solve, fix and PR-link reporters all edit the same Telegram card.
export function rememberFloodWait(info, error, now) {
  const seconds = Number(error.response?.parameters?.retry_after);
  if (Number.isFinite(seconds) && seconds > 0) info.telegramRetryAt = Math.max(info.telegramRetryAt || 0, now + seconds * 1000);
}

export async function deliverProgress(info, now, edit) {
  if (info.telegramRetryAt > now) return false;
  try {
    await edit();
    return true;
  } catch (error) {
    if (deliveryOutcome(error) === 'unchanged') return true;
    rememberFloodWait(info, error, now);
    console.warn('[progress] Telegram edit failed', error.response?.error_code || 'transport');
    return false;
  }
}

/** Keep the business connection and topic for both delivery and receipt verification. */
export function buildSessionNotificationOptions(sessionInfo, verbose = false) {
  const options = { verbose };
  if (sessionInfo?.businessConnectionId) options.business_connection_id = sessionInfo.businessConnectionId;
  if (!sessionInfo?.messageId && sessionInfo?.replyToMessageId) options.reply_to_message_id = sessionInfo.replyToMessageId;
  if (sessionInfo?.messageThreadId !== null && sessionInfo?.messageThreadId !== undefined) options.message_thread_id = sessionInfo.messageThreadId;
  return options;
}
