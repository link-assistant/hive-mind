import { fetchWithRetry } from '../../network-retry.lib.mjs';

export const isId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value);

// No X text, URLs, task output or error details may reach the paid write.
export function replyText(status) {
  switch (status) {
    case 'completed':
      return 'Solve finished';
    case 'failed':
      return 'Solve failed';
    case 'cancelled':
      return 'Solve cancelled';
    default:
      return null;
  }
}

export function xClient({ botId, token }, fetchImpl = globalThis.fetch) {
  if (!isId(botId) || !token?.trim()) throw new Error('Set X_BOT_ID and an OAuth 2.0 user X_ACCESS_TOKEN');
  const headers = { Authorization: `Bearer ${token}` };
  async function request(url, options = {}) {
    const response = await fetchWithRetry(url, { headers, redirect: 'error', ...options }, { fetchImpl, retryRateLimit: false });
    if (!response.ok) throw new Error(`X HTTP ${response.status}`);
    return response.json();
  }

  return {
    async mentions(sinceId) {
      if (!isId(sinceId)) throw new Error('Invalid since_id');
      const url = new URL(`https://api.x.com/2/users/${botId}/mentions`);
      url.searchParams.set('since_id', sinceId);
      url.searchParams.set('tweet.fields', 'entities,author_id');
      url.searchParams.set('max_results', '100');
      // Keep the cursor fixed across newest-first pages. Commit only after
      // retrieving the oldest page so a partial read cannot skip commands.
      const mentions = [];
      const tokens = new Set();
      for (;;) {
        const { data = [], meta, errors } = await request(url);
        if (errors?.length || !Array.isArray(data) || !data.every(item => isId(item.id))) throw new Error('Invalid X mentions response');
        mentions.push(...data);
        const next = meta?.next_token;
        if (!next) return mentions.sort((a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id));
        if (tokens.has(next)) throw new Error('Repeated X pagination token');
        tokens.add(next);
        url.searchParams.set('pagination_token', next);
      }
    },
    async reply(mentionId, status) {
      const text = replyText(status);
      if (!text || !isId(mentionId)) throw new Error('Invalid reply');
      await request('https://api.x.com/2/tweets', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, reply: { in_reply_to_tweet_id: mentionId } }),
      });
    },
  };
}
