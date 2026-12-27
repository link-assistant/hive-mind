import { comment, user } from './records.mjs';
import { adapterCommand } from './routing.mjs';

// Keep each platform's thread ID separate from its first comment ID.
export async function reviewThreads(p, target) {
  const route = p.route(target);
  const thread = (id, first, commentCount, isResolved) => {
    const { inline, position } = first;
    return {
      id,
      isResolved,
      isOutdated: false,
      commentCount,
      commentId: first.id,
      path: position?.new_path || position?.old_path || inline?.path,
      line: position?.new_line ?? position?.old_line ?? inline?.to ?? inline?.from,
      author: first.author?.login || 'ghost',
      body: first.body,
      url: first.url,
      createdAt: first.createdAt,
      resolveCommand: `${adapterCommand()} api repos/${target.owner}/${target.repo}/pulls/${target.number}/threads/THREAD_ID -X PUT -F resolved=true`,
    };
  };
  if (p.gl) {
    const discussions = await p.client.list(route + '/discussions');
    return discussions.flatMap(({ id, notes }) => {
      const first = notes.find(note => note.resolvable && !note.system);
      return first ? [thread(id, comment(first, { ...target, provider: p.name }), notes.length, first.resolved === true)] : [];
    });
  }
  const comments = await p.comments(target);
  const replies = new Map();
  for (const { parent } of comments) {
    if (parent) replies.set(parent.id, (replies.get(parent.id) || 0) + 1);
  }
  return comments.filter(row => row.inline && !row.parent).map(row => thread(row.id, row, 1 + (replies.get(row.id) || 0), Boolean(row.resolution)));
}

export async function reviewActivity(p, target) {
  const pr = await p.getPullRequest(target);
  const comments = (await p.comments(target)).map(row => ({ ...row, login: row.author?.login }));
  const activity = { headSha: pr.headRefOid, headCommittedAt: null, timelineEvents: [], comments, reviews: [], reactions: [] };
  if (pr.headRefOid) {
    const source = p.path({ owner: pr.headRepositoryOwner.login, repo: pr.headRepository.name });
    try {
      const commit = await p.client.request(source + (p.gl ? '/repository/commits/' : '/commit/') + encodeURIComponent(pr.headRefOid));
      activity.headCommittedAt = commit.committed_date || commit.date;
    } catch {
      // Private or deleted fork. Use the caller's session anchor.
    }
  }
  if (p.gl) {
    try {
      const awards = await p.client.list(p.route(target) + '/award_emoji');
      activity.reactions = awards.map(row => ({ login: row.user?.username, content: row.name === 'thumbsup' ? '+1' : row.name, createdAt: row.created_at }));
    } catch {
      // Award visibility is independent of discussion visibility.
    }
  } else {
    activity.reviews = (pr.participants || []).filter(row => row.approved || row.state === 'changes_requested').map(row => ({ login: user(row.user)?.login, state: row.approved ? 'APPROVED' : 'CHANGES_REQUESTED', submittedAt: row.participated_on }));
  }
  return activity;
}

// An update timestamp also moves for labels, pipelines and comments. Only
// use explicit history entries or two consecutive versions of a PR.
export async function contentEdits(p, target) {
  const route = p.route(target);
  const { createdAt } = await p.getEntity(target);
  const edits = [];
  function record(actor, editedAt, field, from, to) {
    if (!editedAt || Number.isNaN(Date.parse(editedAt))) return;
    edits.push({ field, editedAt, editor: user(actor)?.login || null, isBot: actor?.bot === true || actor?.type === 'app', diffSummary: null, from, to });
  }
  if (p.gl) {
    for (const note of await p.client.list(route + '/notes')) {
      if (!note.system) continue;
      if (/^changed (?:the )?description\b/i.test(note.body)) record(note.author, note.created_at, 'body');
      const match = /^changed (?:the )?title from (.+) to (.+)$/i.exec(note.body);
      if (match) record(note.author, note.created_at, 'title', match[1], match[2]);
    }
  } else if (target.type === 'issue') {
    for (const { user: actor, created_on, changes } of await p.client.list(route + '/changes')) {
      if (changes?.title) record(actor, created_on, 'title', changes.title.old, changes.title.new);
      if (changes?.content) record(actor, created_on, 'body');
    }
  } else {
    const history = (await p.client.list(route + '/activity'))
      .map(row => row.update)
      .filter(Boolean)
      .reverse();
    let previous;
    for (const update of history) {
      for (const key of ['title', 'description']) {
        if (previous?.[key] != null && update[key] != null && previous[key] !== update[key]) record(update.author, update.date, key === 'title' ? 'title' : 'body', previous[key], update[key]);
      }
      previous = update;
    }
  }
  return { ok: true, createdAt, edits: edits.sort((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt)) };
}

// Neither notes nor PR activity reliably contains a complete revision
// history. Keep a single record owned by the worker, so a later solve
// session can tell a removed repair from a missing link.
export async function repairHistory(p, target) {
  const account = await p.getCurrentUser();
  const field = p.gl ? 'id' : 'uuid';
  if (!account[field]) throw new Error('Cannot identify the account that repaired issue links');
  const prefix = 'Hive Mind repaired issue links: ';
  const note = (await p.comments(target)).filter(row => row.author?.[field] === account[field] && row.body.startsWith(prefix)).sort((a, b) => b.id - a.id)[0];
  const saved = note ? JSON.parse(note.body.slice(prefix.length)) : [];
  if (!Array.isArray(saved) || !saved.every(key => typeof key === 'string')) throw new Error('Invalid issue link history');
  const keys = new Set(saved);
  return {
    keys,
    async remember(added) {
      const changed = new Set([...keys, ...added]);
      if (changed.size === keys.size) return;
      await p.addComment({ ...target, commentId: note?.id, body: prefix + JSON.stringify([...changed].sort()) });
    },
  };
}
