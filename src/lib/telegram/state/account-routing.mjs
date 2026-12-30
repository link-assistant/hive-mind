// Account events use Telegram's signed dialog IDs, not bare channel IDs.
// https://core.telegram.org/api/bots/ids
import { isDeepStrictEqual } from 'node:util';

const tag = value => String(value?._ ?? value?.className).toLowerCase();
function id(value) {
  const n = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) ? n : NaN;
}
function field(value, native, camel) {
  if (value[native] != null && value[camel] != null) return NaN;
  return id(value[native] ?? value[camel]);
}
function dialog(peer, account) {
  switch (tag(peer)) {
    case 'inputpeerself':
      return account;
    case 'inputpeeruser':
      return field(peer, 'user_id', 'userId');
    case 'inputpeerchat':
      return -field(peer, 'chat_id', 'chatId');
    case 'inputpeerchannel':
      return -1000000000000 - field(peer, 'channel_id', 'channelId');
    default:
      return id(peer);
  }
}

const topicKeys = new Map([
  ['messageTopicForum', 'forum_topic_id'],
  ['messageTopicThread', 'message_thread_id'],
  ['messageTopicDirectMessages', 'direct_messages_chat_topic_id'],
  ['messageTopicSavedMessages', 'saved_messages_topic_id'],
]);
function tdTopic(params) {
  const topic = params.topic_id;
  if (topic == null) return id(params.message_thread_id ?? 0);
  const key = topicKeys.get(topic._);
  const n = key ? id(topic[key]) : NaN;
  return params.message_thread_id != null && id(params.message_thread_id) !== n ? NaN : n;
}
function tdReply(params) {
  const reply = params.reply_to;
  const legacy = params.reply_to_message_id;
  if (!reply) return id(legacy ?? 0);
  if (reply.chat_id && id(reply.chat_id) !== id(params.chat_id)) return NaN;
  const target = id(reply.message_id);
  return legacy != null && id(legacy) !== target ? NaN : target;
}

export function matchesAccountRoute(event, params, account, td) {
  if (!params || typeof params !== 'object') return false;
  if (!event) return true; // Independent outbox operations have no inbound obligation.
  const { chat, topic, msg } = event;
  if (td) {
    const target = tdReply(params);
    return id(params.chat_id) === chat && tdTopic(params) === topic && (target === 0 || target === msg);
  }
  if (dialog(params.peer, account) !== chat || (params.reply_to && params.replyTo)) return false;
  const reply = params.reply_to ?? params.replyTo;
  if (!reply) return topic === 0;
  if (reply.reply_to_peer_id && reply.replyToPeerId) return false;
  const peer = reply.reply_to_peer_id ?? reply.replyToPeerId;
  if (tag(reply) !== 'inputreplytomessage' || (peer && dialog(peer, account) !== chat)) return false;
  const target = field(reply, 'reply_to_msg_id', 'replyToMsgId');
  const top = reply.top_msg_id == null && reply.topMsgId == null ? 0 : field(reply, 'top_msg_id', 'topMsgId');
  // Replies to a topic root or in General omit top_msg_id.
  if (topic > 0 && target === topic) return top === 0;
  return target === msg && top === (topic === 1 ? 0 : topic);
}

export function matchesTdReceipt(params, message) {
  const input = params.input_message_content;
  if (input?._ === 'inputMessageText') {
    if (message?.content?._ !== 'messageText' || typeof input.text?.text !== 'string' || message.content.text?.text !== input.text.text) return false;
    const wanted = input.text.entities ?? [];
    const actual = message.content.text.entities ?? [];
    if (!Array.isArray(wanted) || !Array.isArray(actual)) return false;
    // Automatically detected entities can be added. Hidden targets must
    // agree in both directions even when the visible text is unchanged.
    if (wanted.some(entity => !actual.some(found => isDeepStrictEqual(found, entity)))) return false;
    if (actual.some(entity => ['textEntityTypeTextUrl', 'textEntityTypeMentionName'].includes(entity?.type?._) && !wanted.some(found => isDeepStrictEqual(found, entity)))) return false;
  }
  return message?._ === 'message' && !message.sending_state && id(message.chat_id) === id(params.chat_id) && tdTopic(message) === tdTopic(params) && message.topic_id?._ === params.topic_id?._ && tdReply(message) === tdReply(params);
}
