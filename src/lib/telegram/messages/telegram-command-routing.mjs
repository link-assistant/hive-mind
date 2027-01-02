/**
 * Route commands before both Telegraf's entity handlers and Hive Mind's text
 * fallback. Telegram can enumerate bot administrators and report joins/leaves,
 * but the Bot API has no complete roster of ordinary group members.
 * @see https://github.com/link-assistant/hive-mind/issues/4101
 */
import { recordDelivery } from '../delivery.mjs';
import { boundedProbe } from '../../runtime/probe-deadline.mjs';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLinksStore } from '../state/state-links.mjs';
import { runInBackground } from '../background-task.mjs';
import { parseTelegramCommandPrefix } from './telegram-command-text.mjs';
import { isGroupChat } from './telegram-message-filters.mjs';
import { createTelegramPeerDiscovery } from '../peer-discovery.mjs';
import { TELEGRAM_PRIORITY_LOW, withTelegramRequestPriority } from '../rate-limit.mjs';

const MEMBERSHIP_TIMEOUT_MS = 1500;
export const TELEGRAM_ROUTING_UPDATES = Object.freeze(['message', 'edited_message', 'callback_query', 'chat_member', 'my_chat_member']);

function isBrandedBot(user) {
  return user?.is_bot && (/hive[ _-]*mind|swarm[ _-]*mind/i.test(user.username ?? '') || /(?:^|[^\p{L}\p{N}])(?:hive[ _-]*mind|swarm[ _-]*mind)(?:[ _-]*bot)?(?:$|[^\p{L}\p{N}])/iu.test(user.first_name ?? ''));
}

function isMember(member) {
  return member.status === 'member' || member.status === 'administrator' || member.status === 'creator' || (member.status === 'restricted' && member.is_member);
}

function hasLeft(member) {
  return member.status === 'left' || member.status === 'kicked' || (member.status === 'restricted' && member.is_member === false);
}

function samePeers(previous, current) {
  return current.size === (previous?.size ?? 0) && [...current].every(id => previous?.has(id));
}

async function loadKnownPeers(file, links) {
  const snapshot = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const mirror = snapshot === null && links ? await links.read() : null;
  if (snapshot === null && !mirror) return new Map();
  const rows = JSON.parse(snapshot ?? mirror.snapshot);
  const chats = new Map();
  if (!Array.isArray(rows)) throw new Error('Invalid peer store');
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2) throw new Error('Invalid peer entry');
    const [chatId, ids] = row;
    if (!Number.isSafeInteger(chatId) || chatId >= 0 || chats.has(chatId) || !Array.isArray(ids) || !ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('Invalid peer IDs');
    chats.set(chatId, new Set(ids));
  }
  return chats;
}

/** Known peers are scoped to the chat and to the bot receiving the update. */
export function installTelegramCommandRouting(bot, { stateDir, configuredPeers = [], verbose = false, identity, onError, linksStore }) {
  const log = message => {
    if (verbose) console.log(`[VERBOSE] Telegram command routing: ${message}`);
  };
  const configuredByChat = new Map();
  for (const { source: chatId, target: botId } of configuredPeers) {
    if (!configuredByChat.has(chatId)) configuredByChat.set(chatId, new Set());
    configuredByChat.get(chatId).add(botId);
  }

  let knownPeers;
  let stateFile;
  let links = linksStore;
  let loading;
  let writeTail = Promise.resolve();
  let dirty;
  const checks = new Map();
  const discovery = identity && createTelegramPeerDiscovery(bot.telegram, { ...identity, log });
  const isPeer = user => isBrandedBot(user) || (user?.is_bot && discovery?.isIdentified(user));
  const isKnown = (chatId, id) => knownPeers.get(chatId)?.has(id) || configuredByChat.get(chatId)?.has(id);

  async function initialize(selfId) {
    if (knownPeers) return;
    if (!stateDir || !Number.isSafeInteger(selfId)) {
      knownPeers = new Map();
      return;
    }
    stateFile ??= join(stateDir, `telegram-peers-${selfId}.json`);
    if (discovery) links ??= createLinksStore({ dbPath: stateFile.replace(/\.json$/, '.links'), log });
    loading ??= loadKnownPeers(stateFile, links)
      .then(peers => (knownPeers = peers))
      .finally(() => {
        loading = undefined;
      });
    await loading;
  }

  function setKnownPeers(chatId, ids, left = false) {
    if (!left && (discovery || ids.size)) knownPeers.set(chatId, ids);
    else knownPeers.delete(chatId);
    if (!stateFile) return;
    // Telegraf confirms updates after middleware returns. Queue atomic
    // snapshots in membership order and await each change before confirming it.
    dirty = { snapshot: JSON.stringify([...knownPeers].map(([id, peers]) => [id, [...peers]])) };
    return persistPeers();
  }

  // One active mirror write and only the newest complete snapshot waiting.
  // The primary file owns recovery even if the process exits during a write.
  let mirroring = false;
  let nextMirror;
  function mirrorPeers(snapshot) {
    if (!links) return;
    if (mirroring) {
      nextMirror = snapshot;
      return;
    }
    mirroring = true;
    void runInBackground(
      async () => {
        try {
          if (!(await links.write({ snapshot }))) log('Peer database unavailable. Saved peer snapshot to disk.');
        } finally {
          mirroring = false;
          const next = nextMirror;
          nextMirror = undefined;
          if (next) mirrorPeers(next);
        }
      },
      { label: 'Telegram peer mirror', onError: error => log(`Could not mirror peer IDs (${error.code || error.name})`) }
    );
  }

  function persistPeers() {
    if (!dirty) return;
    const pending = dirty;
    if (pending.writing) return pending.writing;
    const { snapshot } = pending;
    writeTail = writeTail
      .then(async () => {
        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        const temporary = `${stateFile}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, snapshot, { mode: 0o600 });
          await rename(temporary, stateFile);
        } finally {
          await rm(temporary, { force: true }).catch(error => log(`Peer snapshot cleanup failed (${error.code || error.name})`));
        }
        // The JSON rename commits a snapshot. A slow or unavailable optional
        // mirror cannot undo it or make a newer unsaved snapshot clean.
        if (dirty === pending) dirty = undefined;
        mirrorPeers(snapshot);
      })
      .catch(error => log(`Could not save peer IDs (${error.code || error.name})`))
      .finally(() => {
        pending.writing = undefined;
      });
    pending.writing = writeTail;
    return writeTail;
  }

  function observePeers(ctx, chatId, selfId, authors, joined, departed) {
    const { message } = ctx;
    const fromChat = message?.migrate_from_chat_id ?? (message?.migrate_to_chat_id ? chatId : null);
    const toChat = message?.migrate_to_chat_id ?? chatId;
    const previous = knownPeers.get(toChat);
    const ids = new Set(previous);
    if (fromChat) {
      for (const id of knownPeers.get(fromChat) ?? []) ids.add(id);
      for (const id of configuredByChat.get(fromChat) ?? []) ids.add(id);
    }

    for (const author of authors) ids.add(author.id);
    for (const user of joined) {
      if (user.id !== selfId && isPeer(user)) ids.add(user.id);
    }
    if (departed) ids.delete(departed.id);
    if (!samePeers(previous, ids)) return setKnownPeers(toChat, ids);
  }

  function requiresAddress(ctx, chatId, selfId) {
    const known = knownPeers.get(chatId);
    const inFlight = checks.get(chatId);
    if (inFlight && inFlight.known === known && !(inFlight.settled && ctx.intake?.replay)) return inFlight.result;

    const peerIds = new Set([...(known ?? []), ...(configuredByChat.get(chatId) ?? [])]);
    peerIds.delete(selfId);
    const ids = [...peerIds];
    const signal = AbortSignal.timeout(MEMBERSHIP_TIMEOUT_MS);
    // Low priority keeps the rate governor from waiting/retrying on the polling
    // path. Telegraf accepts the abort signal via callApi's third argument.
    const lookup = async (method, payload) => boundedProbe(method, () => withTelegramRequestPriority(TELEGRAM_PRIORITY_LOW, () => ctx.telegram.callApi(method, { chat_id: chatId, ...payload }, { signal })), signal);
    const result = Promise.allSettled([lookup('getChatAdministrators', { return_bots: true }), discovery && !ids.length ? lookup('getChatMemberCount') : null, ...ids.map(id => lookup('getChatMember', { user_id: id }))])
      .then(async ([admins, memberCount, ...members]) => {
        if (checks.get(chatId)?.result !== result || known !== knownPeers.get(chatId)) return 'unknown'; // Membership changed while the lookup was in flight.
        if (memberCount.status === 'rejected') console.warn('[telegram-bot] getChatMemberCount unavailable. Membership remains unverified.', memberCount.reason?.localThrottle ? 'local throttle' : Number(memberCount.reason?.response?.error_code) || (signal.aborted ? 'deadline' : 'transport'));
        const adminList = admins.status === 'fulfilled' && Array.isArray(admins.value) && admins.value.every(entry => Number.isSafeInteger(entry?.user?.id)) ? admins.value : null;
        if (ctx.intake?.routingProbes && (ctx.intake.retried || !adminList || memberCount.status === 'rejected')) {
          const recovered = await ctx.intake.routingProbes({
            getChatAdministrators: admins.reason?.localThrottle ? undefined : Boolean(adminList),
            getChatMemberCount: discovery && !ids.length && !memberCount.reason?.localThrottle ? Number.isSafeInteger(memberCount.value) && memberCount.value > 0 : undefined,
          });
          for (const [operation, failures] of Object.entries(recovered)) recordDelivery(operation, 'delivered', { attempt: failures + 1, verbose: true });
          if (checks.get(chatId)?.result !== result || known !== knownPeers.get(chatId)) return 'unknown';
        }
        const otherAdmins = (adminList ?? []).map(({ user }) => user).filter(user => user?.is_bot && user.id !== selfId);
        const peerAdmins = otherAdmins.filter(isPeer);
        const next = new Set(known);
        let peerPresent = peerAdmins.length > 0;
        let uncertain = !adminList || (discovery && !ids.length && (!Number.isSafeInteger(memberCount.value) || memberCount.value < 1));
        for (const [index, id] of ids.entries()) {
          const member = members[index].status === 'fulfilled' ? members[index].value : null;
          if (member?.user?.id !== id) uncertain = true;
          else if (hasLeft(member)) next.delete(id);
          else if (member.user.is_bot && isMember(member)) {
            peerPresent = true;
            next.add(id);
          } else uncertain = true;
        }
        for (const user of peerAdmins) next.add(user.id);
        if (!samePeers(known, next)) {
          await setKnownPeers(chatId, next);
          if (knownPeers.get(chatId) !== (discovery || next.size ? next : undefined)) return 'unknown';
        }
        discovery?.observeCandidates(ctx, otherAdmins, id => isKnown(chatId, id));

        // A failed read is not evidence that this bot is alone.
        if (uncertain) log('Could not verify membership. Deferring command.');
        if (uncertain || memberCount.status === 'rejected') return { unknown: true, after: 1000 * Math.max(...[admins, memberCount, ...members].map(item => Number(item.reason?.response?.parameters?.retry_after) || 0)) };
        if (peerPresent) return 'addressed';
        const accountedFor = new Set([selfId, ...adminList.map(({ user }) => user?.id)].filter(Number.isSafeInteger)).size;
        return memberCount.value === accountedFor ? 'solo' : 'discover';
      })
      .then(
        value => {
          if (checks.get(chatId)?.result === result) {
            if (!discovery || value === 'unknown' || value?.unknown) checks.delete(chatId);
            else checks.set(chatId, { known: knownPeers.get(chatId), result, settled: true });
          }
          return value;
        },
        error => {
          if (checks.get(chatId)?.result === result) checks.delete(chatId);
          throw error;
        }
      );
    checks.set(chatId, { known, result });
    return result;
  }

  bot.use(async (ctx, next) => {
    const message = ctx.message;
    const selfId = ctx.botInfo?.id;
    if (selfId !== undefined && message?.from?.id === selfId) return;
    const text = message?.text;
    const entity = message?.entities?.[0];
    const hasCommandEntity = typeof text === 'string' && entity?.type === 'bot_command' && entity.offset === 0;
    const prefix = parseTelegramCommandPrefix(text);
    const entityMention = hasCommandEntity ? parseTelegramCommandPrefix(text.slice(0, entity.length))?.botMention : null;
    const mention = entityMention ?? prefix?.botMention;
    const addressedElsewhere = mention && mention.toLowerCase() !== ctx.me?.toLowerCase();
    const command = discovery?.identityCommand(text)?.command;
    const humanWho = command === 'who' && !message.from?.is_bot;
    const dispatch = async () => {
      if (ctx.intake && !(await ctx.intake.claim())) return ctx.intake.acknowledgeDuplicate?.();
      return humanWho ? discovery.reply(ctx) : next();
    };
    if (!isGroupChat(ctx)) return addressedElsewhere ? ctx.intake?.reject('other bot') : dispatch();

    const member = ctx.update?.chat_member?.new_chat_member;
    const joined = message?.new_chat_members ?? (member && isMember(member) ? [member.user] : []);
    const departed = message?.left_chat_member ?? (member && hasLeft(member) ? member.user : null);
    const myMembership = ctx.update?.my_chat_member;
    const membershipUpdate = joined.length || departed || message?.migrate_from_chat_id || message?.migrate_to_chat_id || myMembership;
    const visible = [message?.from, message?.reply_to_message?.from].filter(user => user?.is_bot && user.id !== selfId && user.id !== departed?.id);
    const authors = visible.filter(isPeer);
    const confirmed = discovery?.identifyReply(ctx);
    if (confirmed) authors.push(confirmed);
    const bareCommand = !mention && (prefix || hasCommandEntity);
    if (!membershipUpdate && !authors.length && !bareCommand && !(discovery && visible.length)) return addressedElsewhere ? ctx.intake?.reject('other bot') : dispatch();

    const chatId = ctx.chat.id;
    if (!stateDir) knownPeers ??= new Map();
    else if (!knownPeers) {
      try {
        await initialize(selfId);
      } catch (error) {
        log(`Peer snapshot unavailable (${error.code || error.name})`);
        if (addressedElsewhere) return ctx.intake?.reject('other bot');
        if (bareCommand) return ctx.intake?.defer();
        if (membershipUpdate || authors.length) throw new Error('Peer snapshot unavailable', { cause: error });
        return dispatch();
      }
    }
    if (dirty) await persistPeers();
    if (discovery && (joined.some(u => u.is_bot) || departed?.is_bot || myMembership || message?.migrate_from_chat_id || message?.migrate_to_chat_id)) {
      checks.delete(chatId);
      discovery.resetProbes(chatId);
    }
    if (discovery && !knownPeers.has(chatId)) await setKnownPeers(chatId, new Set());
    if (membershipUpdate || authors.length) await observePeers(ctx, chatId, selfId, authors, joined, departed);
    if (departed) discovery?.resetProbes(chatId, departed.id);
    const migratedFrom = message?.migrate_from_chat_id ?? (message?.migrate_to_chat_id ? chatId : null);
    if (migratedFrom) discovery?.resetProbes(migratedFrom);
    if (myMembership && !isMember(myMembership.new_chat_member)) {
      await setKnownPeers(chatId, new Set(), true);
      return;
    }
    const knowsPeer = id => isKnown(chatId, id);
    discovery?.observeCandidates(ctx, [...joined, ...visible], knowsPeer);
    const selfJoined = joined.some(user => user.id === selfId) || (myMembership && !isMember(myMembership.old_chat_member) && isMember(myMembership.new_chat_member));
    if (discovery && selfJoined) {
      const membership = await requiresAddress(ctx, chatId, selfId);
      discovery.waitForDiscovery(ctx, knowsPeer, membership === 'discover');
    }

    if (addressedElsewhere) return ctx.intake?.reject('other bot');
    // A peer identity probe has its own small response and cannot reach the
    // human /version handler or the bare-command gate that it is discovering.
    if (command && message.from?.is_bot) return discovery.reply(ctx);
    if (!bareCommand) return dispatch();
    async function routeBare() {
      if (dirty) return ctx.intake?.defer();
      const began = performance.now();
      const membership = await requiresAddress(ctx, chatId, selfId);
      if (dirty) return ctx.intake?.defer();
      log('update=' + ctx.update.update_id + ' membership=' + (membership?.unknown ? 'unknown' : membership) + ' elapsedMs=' + Math.round(performance.now() - began));
      const route = async (decision, after) => {
        const known = knownPeers.get(chatId);
        const intake = ctx.intake;
        if (intake?.elect && !message.from?.is_bot) {
          if (intake.eligible?.() === false) return decision === 'dispatch' ? dispatch() : intake.reject('policy');
          const outcome = await intake.elect([...(known ?? [])]);
          log('update=' + ctx.update.update_id + ' ownership=' + outcome);
          if (outcome === 'stale') return;
          if (outcome === 'wait') return intake.defer(after, true);
          if (outcome === 'other') return intake.reject('peer owns command');
          // A peer receipt can settle ownership. Partial membership evidence
          // alone cannot, even when the same lookup failed on the last attempt.
          if (decision === 'unknown') return intake.defer(after);
          if (outcome === 'external') return intake.reject('external peer');
          if (intake.eligible?.() === false) return intake.reject('policy');
          if (known !== knownPeers.get(chatId)) return intake.defer(after);
          if (outcome === 'uncoordinated') return intake.retried ? intake.reject('peer present') : intake.defer(after, true);
          if (decision === 'peer' && known?.size) return dispatch();
        }
        if (decision === 'peer') return intake?.reject('peer present');
        if (decision === 'unknown') return intake?.defer(after);
        return dispatch();
      };
      if (membership === 'unknown' || membership?.unknown) return route('unknown', membership.after);
      if (membership === 'addressed') return route('peer');
      const pending = discovery?.waitForDiscovery(ctx, knowsPeer, membership === 'discover');
      if (!pending) return route('dispatch');
      // A later Telegram polling batch can contain the identity reply. Holding
      // this update open would prevent Telegraf from reading that batch.
      void runInBackground(
        async () => {
          const verified = await pending;
          if (knownPeers.get(chatId)?.size) return route('peer');
          if (!verified) return route('unknown');
          // A reply or a new peer's probe can expose another candidate during
          // the first round. Give the live probes one bounded round to finish.
          const followUp = discovery.waitForDiscovery(ctx, knowsPeer, false);
          if (followUp && !(await followUp)) return route('unknown');
          if (knownPeers.get(chatId)?.size) return route('peer');
          await route('dispatch');
        },
        { label: 'Telegram command discovery', onError: onError && (error => onError(error, ctx)) }
      );
    }
    // A durable receipt owns recovery. A slow membership request must
    // never keep Telegraf from fetching the next batch.
    if (!ctx.intake?.backgroundRouting) return routeBare();
    void runInBackground(routeBare, { label: 'Telegram membership', onError: onError && (error => onError(error, ctx)) });
  });

  // Called after getMe and polling ownership have been established. Use the
  // same in-flight check as incoming updates, and keep startup off the poll path.
  return async function discoverOnLaunch() {
    const selfId = bot.botInfo?.id;
    if (!discovery || !Number.isSafeInteger(selfId)) return;
    if (!stateDir) knownPeers ??= new Map();
    else if (!knownPeers) await initialize(selfId);
    /* eslint-disable no-await-in-loop -- serialize startup API calls to respect the bot rate limit */
    for (const id of new Set([...knownPeers.keys(), ...configuredByChat.keys()])) {
      if (!Number.isSafeInteger(id) || id >= 0) continue;
      if (!knownPeers.has(id)) await setKnownPeers(id, new Set());
      const ctx = { chat: { id }, botInfo: bot.botInfo, telegram: bot.telegram, message: { date: Math.floor(Date.now() / 1000) } };
      const membership = await requiresAddress(ctx, id, selfId);
      if (membership === 'discover') await discovery.waitForDiscovery(ctx, peer => isKnown(id, peer), true);
      /* eslint-enable no-await-in-loop */
    }
  };
}
