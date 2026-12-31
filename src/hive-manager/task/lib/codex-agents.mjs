// Local inspection only. Join an observed parent to its own stock rollout.
// SQLite "open" records resumability, not a running turn. Never publish paths,
// arguments, roles, output, or credentials from either source.
import { open, realpath, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { stripSessionLogPrefix } from '../../../lib/runtime/child-exit.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export function parentThread(line) {
  const data = stripSessionLogPrefix(line).replace(/^\[STDOUT\]\s*/, '');
  if (data.startsWith('{') && data.includes('"thread.started"')) {
    try {
      const event = JSON.parse(data);
      if (event.type === 'thread.started' && uuid.test(event.thread_id)) return event.thread_id;
    } catch {
      /* A partial line cannot establish identity. */
    }
  }
  const id = /^📌 Session ID: (\S+)$/.exec(data)?.[1];
  if (uuid.test(id)) return id;
}

export function agentActivity(id, edges, policy, live) {
  const attempts = new Set(),
    refused = new Set(),
    children = new Map();
  let slots = null,
    first = null,
    last = null,
    peak = 0,
    partial = false,
    running = 0,
    matched = false,
    v1 = false;
  const conflict = new Set();
  function observe(row) {
    const item = row?.payload;
    if (row?.type === 'session_meta') {
      if (item?.id !== id || matched) throw new Error('Unexpected rollout identity');
      matched = true;
    }
    if (!matched) throw new Error('Missing rollout identity');
    if (!item) return;
    if (row.type === 'response_item') {
      if (item.type === 'message' && item.role === 'developer' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (typeof part?.text !== 'string' || !part.text.includes('<multi_agent_role>')) continue;
          const m = /^There are ([1-9]\d{0,8}) available concurrency slots, meaning that up to \1 agents can be active at once, including you\.$/mu.exec(part.text);
          if (m) {
            if (slots !== null && slots !== Number(m[1])) conflict.add('changed slots');
            slots = Number(m[1]);
          }
        }
      }
      if (typeof item.call_id !== 'string' || item.call_id.length > 256) return;
      if (item.type === 'function_call' && item.name === 'spawn_agent' && [undefined, 'collaboration', 'multi_agent_v1'].includes(item.namespace)) attempts.add(item.call_id);
      if (item.type === 'function_call_output' && attempts.has(item.call_id) && typeof item.output === 'string' && /^collab spawn failed: agent thread limit reached\b/u.test(item.output)) refused.add(item.call_id);
      return;
    }
    let activity = item.item;
    // V1 records the spawn's completion rather than the child's turn end.
    // These rows alone cannot prove the number of simultaneous running turns.
    if (activity?.type === 'CollabAgentToolCall' && activity.sender_thread_id === id && activity.tool === 'spawn_agent' && activity.status === 'completed' && activity.receiver_thread_ids?.length === 1) {
      v1 = true;
      activity = { type: 'SubAgentActivity', kind: 'started', agent_thread_id: activity.receiver_thread_ids[0] };
    }
    if (row.type !== 'event_msg' || item.type !== 'item_completed' || activity?.type !== 'SubAgentActivity' || !uuid.test(activity.agent_thread_id)) return;
    const child = activity.agent_thread_id;
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at)) {
      partial = true;
      return;
    }
    const time = new Date(at).toISOString();
    if (activity.kind === 'started' && !children.has(child)) {
      children.set(child, { startedAt: time, status: 'started' });
      first ??= time;
      peak = Math.max(peak, ++running);
    } else if (['completed', 'failed', 'cancelled', 'interrupted'].includes(activity.kind)) {
      const state = children.get(child);
      if (!state || time < state.startedAt) {
        partial = true;
        return;
      }
      if (state.status === 'started') {
        running--;
        state.status = activity.kind;
        state.endedAt = time;
        last = time;
      }
    }
  }
  function summary() {
    if (!matched || (!slots && !attempts.size && !children.size)) return { parent: id.slice(0, 8), coverage: 'unknown' };
    const observed = slots === null ? null : slots - 1;
    if (policy && observed !== null && observed !== Math.min(policy.limit, policy.v2SpawnLimit ?? policy.limit)) conflict.add('restart required to apply changed policy');
    if (edges.length !== children.size || edges.some(row => !children.has(row.child_thread_id))) conflict.add('SQLite and rollout disagree');
    const states = [...children.values()];
    const unknown = v1 || partial || conflict.has('SQLite and rollout disagree');
    const count = n => (unknown && n === 0 ? null : n);
    return { parent: id.slice(0, 8), coverage: unknown ? 'partial' : 'observed', slots, observedSpawnLimit: observed, attempts: count(attempts.size), refusals: count(refused.size), accepted: count(states.length), open: edges.filter(e => e.status === 'open').length, running: unknown || (!live && running) ? null : running, completed: count(states.filter(s => s.status === 'completed').length), peak: v1 ? null : count(peak), firstStartedAt: first, lastEndedAt: last, children: states.slice(0, 256), conflicts: [...conflict] };
  }
  return {
    observe,
    summary,
    truncate: () => {
      partial = true;
    },
  };
}

async function safeFile(path) {
  if ((await realpath(path)) !== path) throw new Error('Unexpected history link');
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid()) throw new Error('Unexpected history file');
}

async function fromHistory(base, dir, id, policy, live) {
  const file = join(dir, 'state_5.sqlite');
  await safeFile(file);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  let path, edges;
  try {
    // Ignore executable schema objects and fail closed on shape changes.
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    if (db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('threads','thread_spawn_edges') AND sql NOT LIKE 'CREATE VIRTUAL%'").get().n !== 2) return;
    path = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(id)?.rollout_path;
    edges = db.prepare('SELECT child_thread_id,status FROM thread_spawn_edges WHERE parent_thread_id=? LIMIT 4097').all(id);
  } finally {
    db.close();
  }
  if (typeof path !== 'string' || !basename(path).endsWith('-' + id + '.jsonl') || edges.length > 4096) return;
  const relative = /(?:^|\/)(sessions\/\d{4}\/\d{2}\/\d{2}|archived_sessions)\/(rollout-[\dT:-]+-[a-f0-9-]+\.jsonl)$/u.exec(path);
  if (!relative) return;
  const local = join(base, relative[1], relative[2]);
  await safeFile(local);
  const activity = agentActivity(id, edges, policy, live);
  const handle = await open(local, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1) return;
    const size = info.size;
    const bound = 128 * 1024 * 1024;
    if (!size) return;
    let line = '',
      overflow = false;
    for await (const chunk of handle.createReadStream({ autoClose: false, encoding: 'utf8', end: Math.min(size, bound) - 1 })) {
      const parts = chunk.split('\n');
      for (const [i, part] of parts.entries()) {
        if (!overflow) line += part;
        if (line.length > 1024 * 1024) {
          overflow = true;
          line = '';
          activity.truncate();
        }
        if (i === parts.length - 1) break;
        if (!overflow && line) activity.observe(JSON.parse(line));
        overflow = false;
        line = '';
      }
    }
    if (size > bound || line || overflow) activity.truncate();
    return activity.summary();
  } finally {
    await handle.close();
  }
}

export async function inspectCodexParents(ids, policy, { home = homedir(), container, live = false } = {}) {
  const base = join(home, '.codex'),
    sqlite = join(base, '.hive-mind-sqlite');
  const dirs = [sqlite];
  if (/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(container || '')) dirs.unshift(join(sqlite + '-forks', container, 'work'));
  const results = [];
  for (const id of [...new Set(ids)].filter(i => uuid.test(i)).slice(-8)) {
    let result;
    for (const dir of dirs) {
      try {
        result = await fromHistory(base, dir, id, policy, live);
      } catch {
        /* Unreadable storage, missing files and schema drift give no counts. */
      }
      if (result) break;
    }
    results.push(result ?? { parent: id.slice(0, 8), coverage: 'unknown' });
  }
  return results;
}
