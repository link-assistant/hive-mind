// Persist TDLib push events synchronously. TDLib owns its update cursor, so
// losing an event at this boundary needs an independent history check.
import { randomUUID } from 'node:crypto';
import { boundedProbe } from '../../runtime/probe-deadline.mjs';
import { networkFailure } from '../../network/policy.mjs';

export function tdListener({ db, transaction, now, account, capture, client }) {
  return ({ normalize, signal, onError }) => {
    if (typeof normalize !== 'function' || typeof onError !== 'function' || !signal || !client.on || !client.off) throw new Error('TDLib intake needs a normalizer, abort signal and failure handler');
    signal.throwIfAborted();
    const detach = () => {
      client.off('update', receive);
      signal.removeEventListener('abort', detach);
    };
    function receive(update) {
      try {
        transaction(() => {
          capture(normalize(update));
          db.prepare('UPDATE account_streams SET seen=? WHERE account=?').run(now(), account);
        });
      } catch (error) {
        detach();
        try {
          db.prepare("UPDATE account_streams SET fault='gap' WHERE account=?").run(account);
        } finally {
          onError(error);
        }
      }
    }
    signal.addEventListener('abort', detach, { once: true });
    client.on('update', receive);
    return detach;
  };
}

const tag = value => String(value?._ ?? value?.className).toLowerCase();
const valid = n => Number.isSafeInteger(n) && n > 0;
const channelId = value => Number(value?.channel_id ?? value?.channelId);

// Each explicitly authorized channel has its own pts and ownership fence.
// Never borrow a global cursor or fast-forward past a missing difference.
export function channelReader({ db, transaction, now, account, capture, invoke }) {
  return async ({ channel, pts, normalize, signal }) => {
    signal?.throwIfAborted();
    const id = channelId(channel);
    if (!valid(id) || !valid(pts) || typeof normalize !== 'function') throw new Error('Invalid channel or initial checkpoint');
    const owner = randomUUID();
    const claim = db
      .prepare(
        `INSERT INTO account_channels(account,channel,pts,owner,until) VALUES(?,?,?,?,?)
      ON CONFLICT(account,channel) DO UPDATE SET owner=excluded.owner,until=excluded.until WHERE until<=? RETURNING pts`
      )
      .get(account, id, pts, owner, now() + 35000, now());
    if (!claim) throw new Error('Another owner controls channel intake');
    const timeout = AbortSignal.timeout(30000);
    const attempt = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let fault;
    try {
      const params = { channel, pts: claim.pts, filter: { _: 'channelMessagesFilterEmpty' }, limit: 100 };
      const page = await boundedProbe('Telegram channel updates', () => invoke({ method: 'updates.getChannelDifference', params }, { signal: attempt }), attempt);
      const kind = tag(page);
      const empty = kind === 'updates.channeldifferenceempty';
      if (kind === 'updates.channeldifferencetoolong') {
        fault = 'gap';
        throw new Error('Telegram channel gap requires authorized history');
      }
      if ((!empty && kind !== 'updates.channeldifference') || !valid(page.pts) || page.pts < claim.pts) throw new Error('Invalid channel cursor');
      const messages = empty ? [] : (page.new_messages ?? page.newMessages);
      const changes = empty ? [] : (page.other_updates ?? page.otherUpdates);
      if (!Array.isArray(messages) || !Array.isArray(changes) || messages.length + changes.length > 1000) throw new Error('Invalid channel page');
      transaction(() => {
        attempt.throwIfAborted();
        if (!db.prepare('UPDATE account_channels SET pts=?,seen=?,fault=NULL,until=0 WHERE account=? AND channel=? AND owner=? AND until>?').run(page.pts, now(), account, id, owner, now()).changes) throw new Error('Lost channel lease');
        for (const [group, items] of [
          ['message', messages],
          ['update', changes],
        ])
          for (const item of items) {
            const peer = item.peer_id ?? item.peerId ?? item.message?.peer_id ?? item.message?.peerId ?? item;
            if (tag(item) === 'updatechanneltoolong' || channelId(peer) !== id) {
              fault = 'gap';
              throw new Error('Unverified channel identity or gap');
            }
            capture(normalize(item, group));
          }
      });
      return { final: page.final === true, timeout: page.timeout };
    } catch (error) {
      db.prepare('UPDATE account_channels SET fault=coalesce(fault,?),until=0 WHERE account=? AND channel=? AND owner=?').run(fault ?? networkFailure(error).code, account, id, owner);
      throw error;
    }
  };
}
