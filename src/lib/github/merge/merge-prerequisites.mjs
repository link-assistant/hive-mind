#!/usr/bin/env node
import { issueUrlFor as hostingIssueUrl } from '../../git-hosting/context.mjs';
import { parseCloudUrl } from '../../git-hosting/hosts.mjs';
import { conversationPath, currentHost, pullUrlFor } from '../../git-hosting/context.mjs';
/**
 * Issue #4082 (case 6): merge-order prerequisites declared for a pull request.
 *
 * A session summary said "merge the companion PR in the other repository
 * first", and hive-mind still posted "✅ Ready to merge" with only "CI passed,
 * no conflicts, no uncommitted changes". A reader of that final status comment
 * would merge in the wrong order.
 *
 * This module finds such declarations in the pull request description and in
 * the latest working session summary, then checks each referenced pull
 * request or issue:
 *   - a pull request is satisfied only once it is merged;
 *   - an issue is satisfied once it is closed;
 *   - a reference whose state cannot be read stays unsatisfied;
 *   - a declaration without any link ("merge the companion PR first") cannot
 *     be checked, so it stays unsatisfied and is named for a human.
 *
 * Related: #3924, #3911.
 * @see https://github.com/link-assistant/hive-mind/issues/4082
 */

import { isAutomatedWorkingSessionSummaryComment, WORKING_SESSION_SUMMARY_MARKER } from '../comments/tool-comments.mjs';

// Phrases that declare an order even without a link. Each is imperative or
// modal ("must be merged first"), so a past-tense report such as "I merged the
// default branch first" does not match.
// Sentence text: a dot only ends a sentence when whitespace or the end follows, so URLs (github.com) stay inside.
const SENTENCE_CHAR = String.raw`(?:[^.;\n]|\.(?!\s|$))`;
const LINK_OPTIONAL_PATTERNS = [
  // "Merge the companion PR in the other repository first", "please merge #12 first"
  new RegExp(String.raw`(?:^|[.;:!?]\s+|^\s*(?:[-*+]|\d+[.)])\s+|\b(?:please|then|and|so)\s+)merge\s+(?!this\b|it\b)${SENTENCE_CHAR}{1,160}?\s+first\b`, 'i'),
  // "#12 must be merged first", "needs to be merged before this one"
  /\b(?:must|needs?\s+to|should|has\s+to|have\s+to|is\s+to)\s+(?:be\s+)?merged\s+(?:first|before)\b/i,
  // "Merge this PR only after ...", "merge it after"
  /\bmerge\s+(?:this|it)\s+(?:pr\s+|pull\s+request\s+|one\s+)?(?:only\s+)?after\b/i,
];
// "Do not merge before #12", "don't merge until the companion PR lands"
const DO_NOT_MERGE_BEFORE_PATTERN = new RegExp(String.raw`\b(?:do\s+not|don'?t|never)\s+merge\b${SENTENCE_CHAR}{0,120}?\b(?:before|until)\b`, 'i');
const NEGATION_PATTERN = /\b(?:no|not|never|without|none|nothing)\b|n't\b/i;

const URL_REFERENCE = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d+)\b/gi;
const QUALIFIED_REFERENCE = /(?:^|[^\w/.-])([\w.-]+)\/([\w.-]+)#(\d+)\b/g;
const LOCAL_REFERENCE = /(?:^|[^\w/#&])#(\d+)\b/g;

/**
 * HTML comments removed until none is left. One pass is not enough:
 * `<!<!-- x -->-- y` leaves a new `<!--`. An unterminated comment hides the
 * rest of the text on GitHub, so it is dropped to the end here too, and a
 * quoted declaration can never open a comment in our status comment.
 */
export const stripHtmlComments = text => {
  let current = String(text || '');
  let previous;
  do {
    previous = current;
    current = current.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  } while (current !== previous);
  return current;
};

/** Prose lines only: fenced code, quoted text (often the issue being quoted), HTML comments and inline code are dropped. */
const proseLines = text => {
  const lines = [];
  let inFence = false;
  const withoutComments = stripHtmlComments(text);
  for (const raw of withoutComments.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || /^\s*(?:>|[-*+]\s+\[[xX]\])/.test(raw)) continue;
    const line = raw
      .replace(/`[^`\n]*`/g, ' ')
      .replace(/"[^"]*"|“[^”]*”|‘[^’]*’/g, ' ')
      .replace(/^\s*(?:#{1,6}|[-*+]|\d+[.)])\s+(?:\[ \]\s+)?/, '')
      .replaceAll('**', '')
      .replace(/(?<!\w)__|__(?!\w)/g, '')
      .trim();
    if (line) lines.push(line);
  }
  return lines;
};

/** References named in a line, as `{ owner, repo, number }` (the pull request's own repository for a bare `#N`). */
export const extractReferences = (line, { owner, repo } = {}) => {
  const references = [];
  const seen = new Set();
  const add = (refOwner, refRepo, number, type) => {
    if (!refOwner || !refRepo || !number) return;
    const key = `${type || ''}:${refOwner.toLowerCase()}/${refRepo.toLowerCase()}#${number}`;
    if (seen.has(key)) return;
    seen.add(key);
    references.push({ owner: refOwner, repo: refRepo, number: Number(number), ...(type ? { type } : {}) });
  };
  let rest = String(line || '');
  rest = rest.replace(/https?:\/\/(?:gitlab\.com|bitbucket\.org)\/[\w./-]+\/(?:merge_requests|pull-requests|issues|work_items)\/[1-9]\d*/gi, url => {
    const ref = parseCloudUrl(url);
    if (ref?.valid && currentHost().name === ref.provider) add(ref.owner, ref.repo, ref.number, ref.type);
    return ' ';
  });
  if (currentHost().name === 'github') for (const match of rest.matchAll(URL_REFERENCE)) add(match[1], match[2], match[3]);
  rest = rest.replace(URL_REFERENCE, ' ');
  for (const match of rest.matchAll(QUALIFIED_REFERENCE)) add(match[1], match[2], match[3]);
  rest = rest.replace(QUALIFIED_REFERENCE, ' ');
  for (const match of rest.matchAll(LOCAL_REFERENCE)) add(owner, repo, match[1]);
  return references;
};

// Mask URLs before splitting sentences. Link destinations determine identity,
// even when the label names another issue. Ignore fragments on unrelated sites.
const referenceToken = /https?:\/\/[^\s<>()[\]]+|(?<![\w/#&.-])(?:[\w.-]+\/[\w.-]+)?#[1-9]\d*\b/gi;
const relation = /^(?:also\s+)?(?:(?:the |this )?(?:pr|mr|pull request|merge request|change|merge|it)(?: is)?\s+)?(?:depends? on|dependent on|blocked (?:by|on)|requires merging|(?:merge )?prerequisites?)\b\s*:?\s*/i;
const orderBefore = /\b(?:(?:do not|don'?t|never) merge(?: this(?: pr| pull request)?)? (?:before|until)|merge (?:this|it)(?: pr| pull request| one)? (?:only )?after)\s+/i;

function referenceList(rest) {
  const refs = [];
  while (rest) {
    const match = rest.match(/^(?:the |companion |upstream |issue |pull request |pr |mr ){0,4}\(?(§\d+§)/i);
    if (!match) break;
    refs.push(match[1]);
    rest = rest.slice(match[0].length);
    const join = rest.match(/^\)?\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)/i);
    if (!join) break;
    rest = rest.slice(join[0].length);
  }
  return { refs, rest };
}

function dependencies(clause) {
  const direct = clause.match(relation);
  if (direct) return referenceList(clause.slice(direct[0].length)).refs;
  const order = clause.match(orderBefore);
  if (order) return referenceList(clause.slice(order.index + order[0].length)).refs;
  const imperative = clause.match(/^(?:please |then )?merge\s+/i);
  if (imperative) {
    const { refs, rest } = referenceList(clause.slice(imperative[0].length));
    if (/^\)?\s+(?:first|before\b)/i.test(rest)) return refs;
  }
  const after = clause.match(/\bafter\s+/i);
  const { refs, rest } = referenceList(after ? clause.slice(after.index + after[0].length) : clause);
  if (after ? /^\)?\s+(?:is|are|has been|have been|gets?) merged\b/i.test(rest) : /^\)?\s+(?:(?:must|needs? to|should|has to|have to|is to) (?:be )?merged (?:first|before)|(?:is|are) (?:a )?(?:merge )?prerequisites?\b)/i.test(rest)) return refs;
  return [];
}

function tokenize(line, context) {
  const references = new Map();
  const text = line
    .replaceAll('§', ' ')
    .replace(/!?\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, ' $1 ')
    .replace(/<((?:https?):\/\/[^>]+)>/gi, '$1')
    .replace(referenceToken, value => {
      const suffix = value.match(/[.,;!?]+$/)?.[0] || '';
      const raw = value.slice(0, value.length - suffix.length);
      if (/^https?:/i.test(raw) && !/^https?:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/[1-9]\d*\/?(?:[?#].*)?|(?:gitlab\.com|bitbucket\.org)\/.+)$/i.test(raw)) return 'URL' + suffix;
      const [reference] = extractReferences(raw.split('?')[0], context);
      if (!reference || !Number.isSafeInteger(reference.number)) return 'URL' + suffix;
      const key = '§' + references.size + '§';
      references.set(key, { raw, reference });
      return key + suffix;
    });
  return { text, references };
}

/**
 * Merge-order declarations in a text.
 *
 * @param {string} text - pull request description or session summary
 * @param {Object} context - `{ owner, repo, selfNumbers }`; `selfNumbers` are this pull request and its issue, never prerequisites
 * @returns {Array<{ text: string, references: Array<{owner, repo, number}> }>}
 */
export const findMergePrerequisiteDeclarations = (text, { owner, repo, selfNumbers = [] } = {}) => {
  const self = new Set(selfNumbers.filter(Boolean).map(Number));
  const isSelf = ref => ref.owner?.toLowerCase() === String(owner || '').toLowerCase() && ref.repo?.toLowerCase() === String(repo || '').toLowerCase() && (ref.type ? Number(selfNumbers[ref.type === 'pull' ? 0 : 1]) === ref.number : self.has(ref.number));
  const declarations = [];
  for (const line of proseLines(text)) {
    // Acceptance is independent of issue state and green automated checks.
    // Never resolve an explicit hold just because a nearby link has closed.
    if (/\b(?:acceptance(?: criteria)?(?: and [^.!?\n]{1,100})? (?:is|remains?|are) (?:incomplete|open|pending|blocked|unverified)|goal status:\s*blocked)\b/i.test(line)) {
      declarations.push({ text: 'Acceptance remains open. Verify outstanding requirements before merging.', references: [] });
      continue;
    }
    const masked = tokenize(line, { owner, repo });
    for (const clause of masked.text.split(/(?<=[.!?;])\s+|,?\s+(?:but|and|then)\s+(?=(?:this pr |also )?(?:depends? on|blocked by|merge |prerequisite))/i)) {
      const trimmed = clause.trim();
      const refs = dependencies(trimmed);
      const references = refs.map(key => masked.references.get(key).reference).filter(ref => !isSelf(ref));
      if (!references.length) {
        if (refs.length) continue;
        const hold = DO_NOT_MERGE_BEFORE_PATTERN.test(trimmed) || (!NEGATION_PATTERN.test(trimmed) && LINK_OPTIONAL_PATTERNS.some(pattern => pattern.test(trimmed)));
        if (!hold) continue;
      }
      declarations.push({ text: trimmed.replace(/§\d+§/g, key => masked.references.get(key).raw), references });
    }
  }
  return declarations;
};

const latestSummaryRow = comments => (Array.isArray(comments) ? comments : []).findLast(comment => isAutomatedWorkingSessionSummaryComment(comment?.body) || String(comment?.body || '').includes(`## ${WORKING_SESSION_SUMMARY_MARKER}`));

/** The body of the latest working session summary comment, or ''. */
export const latestSessionSummary = comments => {
  return latestSummaryRow(comments)?.body || '';
};

const readJson = async (commandRunner, path, paginate = false) => {
  try {
    if (!commandRunner) {
      // The shared merge boundary uses the same routed, rate-limited reads as the issue gate.
      const { ghJson, runLinkGh } = await import('../issues/issue-link-verification.mjs');
      return await ghJson(runLinkGh, ['api', path, ...(paginate ? ['--paginate', '--slurp'] : [])]);
    }
    const result = paginate ? await commandRunner`gh api ${path} --paginate --slurp` : await commandRunner`gh api ${path}`;
    if (result?.code !== 0) return null;
    return JSON.parse(result.stdout.toString() || 'null');
  } catch {
    return null;
  }
};

/** State of a referenced pull request or issue: `{ kind, state, resolved, url, title }`. */
export const checkReferenceState = async (reference, commandRunner) => {
  const pull = reference.type === 'pull';
  const data = await readJson(commandRunner, `repos/${reference.owner}/${reference.repo}/${pull ? 'pulls' : 'issues'}/${reference.number}`);
  const fallbackUrl = (pull ? pullUrlFor : hostingIssueUrl)(reference.owner, reference.repo, reference.number);
  if (!data || typeof data !== 'object' || data.errors || data.error || data.message || (data.number != null && data.number !== reference.number) || !['open', 'closed', 'merged'].includes(data.state)) return { ...reference, kind: 'unknown', state: 'unknown', resolved: false, url: fallbackUrl, title: null };
  const isPullRequest = pull || Boolean(data.pull_request);
  const mergedAt = data.pull_request?.merged_at || (pull && data.merged_at);
  const merged = typeof mergedAt === 'string' && Number.isFinite(Date.parse(mergedAt)) && data.state !== 'open';
  const state = isPullRequest ? (merged ? 'merged' : data.state) : data.state;
  return { ...reference, kind: isPullRequest ? 'pull request' : 'issue', state: state || 'unknown', resolved: isPullRequest ? merged : data.state === 'closed', url: (isPullRequest ? pullUrlFor : hostingIssueUrl)(reference.owner, reference.repo, reference.number), title: data.title || null };
};

/**
 * Declared merge prerequisites of a pull request and whether each is satisfied.
 *
 * @returns {Promise<{ ok: boolean, prerequisites: Array, unresolved: Array }>} each prerequisite is
 *   `{ source, text, references: Array<{ ...state }>, resolved }`.
 */
export const checkMergePrerequisites = async ({ owner, repo, prNumber, issueNumber, commandRunner, snapshot }) => {
  const context = { owner, repo, selfNumbers: [prNumber, issueNumber] };
  const pullRequest = snapshot?.pr ?? (await readJson(commandRunner, `repos/${owner}/${repo}/pulls/${prNumber}`));
  const pages = await readJson(commandRunner, conversationPath(owner, repo, prNumber), true);
  const comments = Array.isArray(pages) && pages.length && pages.every(page => Array.isArray(page) && page.every(row => typeof row?.body === 'string' && !row.errors && !row.error)) ? pages.flat() : null;
  const ok = !!pullRequest && !pullRequest.errors && !pullRequest.error && (pullRequest.number == null || pullRequest.number === Number(prNumber)) && (typeof pullRequest.body === 'string' || pullRequest.body === null);

  const summary = latestSummaryRow(comments);
  const sourceUrl = pullUrlFor(owner, repo, prNumber);
  const anchor = { github: 'issuecomment-', gitlab: 'note_', bitbucket: 'comment-' }[currentHost().name];
  const sources = [
    { source: 'pull request description', sourceUrl, text: pullRequest?.body || '' },
    { source: 'working session summary', sourceUrl: anchor && /^[1-9]\d*$/.test(summary?.id) ? sourceUrl + '#' + anchor + summary.id : sourceUrl, text: summary?.body || '' },
  ];
  const prerequisites = [];
  if (!ok || !comments) prerequisites.push({ source: !ok ? 'pull request description' : 'working session summary', text: 'Acceptance could not be checked. Retry the GitHub lookup.', references: [], resolved: false });
  const stateCache = new Map();
  for (const { source, text, sourceUrl: link } of sources) {
    for (const declaration of findMergePrerequisiteDeclarations(text, context)) {
      const references = [];
      for (const reference of declaration.references) {
        const key = `${reference.type || ''}:${reference.owner}/${reference.repo}#${reference.number}`.toLowerCase();
        if (!stateCache.has(key)) stateCache.set(key, await checkReferenceState(reference, commandRunner));
        references.push(stateCache.get(key));
      }
      // A declaration without a link cannot be checked: a human has to confirm it.
      const resolved = references.length > 0 && references.every(reference => reference.resolved);
      prerequisites.push({ source, text: declaration.text, references, resolved, sourceUrl: link });
    }
  }
  return { ok: ok && Boolean(comments), prerequisites, unresolved: prerequisites.filter(prerequisite => !prerequisite.resolved) };
};

const describeReference = reference => `[${reference.owner}/${reference.repo}#${reference.number}](${reference.url}) is ${reference.state === 'unknown' ? 'in an unknown state (it could not be read)' : reference.state === 'merged' ? 'merged' : reference.kind === 'pull request' ? `${reference.state} and not merged` : reference.state}`;

// Never copy a partial Markdown construct into a status. Keep canonical links
// outside the bounded, single-line excerpt and truncate by Unicode code point.
export function evidenceText(value, limit = 180) {
  const chars = Array.from(
    String(value)
      .replace(/https?:\/\/[^\s)]+/gi, '[link]')
      .replace(/\s+/gu, ' ')
      .trim()
  );
  return (chars.length > limit ? chars.slice(0, limit).join('') + '…' : chars.join('')).replace(/[&<>\\*`_[\]~|@]/gu, c => '&#' + c.codePointAt(0) + ';').replace(/:\/\//g, '&#58;//');
}

export const formatPrerequisitesForComment = prerequisites =>
  (prerequisites || []).map(prerequisite => {
    const open = prerequisite.references.filter(reference => !reference.resolved);
    const detail = open.length > 0 ? open.map(describeReference).join(', ') : 'no link to check, so confirm it manually';
    const link = prerequisite.sourceUrl ? ` ([source](${prerequisite.sourceUrl}))` : '';
    return `- Declared in the ${prerequisite.source}: "${evidenceText(prerequisite.text)}" — ${detail}${link}`;
  });

export function prerequisiteHold(result) {
  if (!result?.ok) return { reason: 'merge_prerequisite_unverified', title: 'Merge prerequisites', message: 'Merge prerequisites could not be verified.', resolution: 'Check access to the description and session summaries, then retry.', items: [] };
  const count = result.unresolved.length;
  if (!count) return null;
  return { reason: 'merge_prerequisite', title: 'Merge prerequisites', message: count === 1 ? '1 declared merge prerequisite is unmet.' : `${count} declared merge prerequisites are unmet.`, resolution: 'Resolve the declared dependencies or correct the declaration, then retry.', items: formatPrerequisitesForComment(result.unresolved) };
}

export const asMergeBlocker = ({ reason, message, resolution, items }) => ({ reason, message, resolution, details: items.map(line => line.replace(/^- /, '')) });

export default {
  stripHtmlComments,
  findMergePrerequisiteDeclarations,
  extractReferences,
  latestSessionSummary,
  checkReferenceState,
  checkMergePrerequisites,
  formatPrerequisitesForComment,
};
