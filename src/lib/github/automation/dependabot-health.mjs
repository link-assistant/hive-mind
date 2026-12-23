/**
 * Dependabot runs that pass while updating nothing (issue #4055).
 *
 * With one multi-ecosystem group, an open group pull request blocks the next
 * one: every scheduled job logs "Detected existing pull request … Deferring
 * creation of a new pull request" and the follow-up `recreate` job refreshes
 * only the dependencies the pull request already had
 * (dependabot/dependabot-core#16791). Pull request #2285 stayed open for 52
 * days, obsolete since main moved to a newer major and showing 37 "Dependabot
 * is rebasing this PR" banners. Every Dependabot run in that time passed.
 */
export const DEPENDABOT_LOGIN = 'dependabot[bot]';
/** Review deadline for an open update. */
export const MAX_OPEN_DAYS = 14;
/** One banner is a rebase in progress; several mean the rebase never finishes. */
export const MAX_REBASE_BANNERS = 2;
const REBASE_BANNER = 'Dependabot is rebasing this PR';

// Dependabot leaves old multi-ecosystem PRs open when the group is
// removed. Require both the generated title and branch to identify one.
// An edited title, unknown branch format or missing config stays in scope.
function retiredGroup(pull, config) {
  const name = /^Bump the "([a-zA-Z0-9_-]+)" group with \d+ updates? across multiple ecosystems$/u.exec(pull.title)?.[1];
  const branch = /^dependabot\/([a-zA-Z0-9_]+)-[a-f0-9]{10}$/u.exec(pull.head?.ref)?.[1];
  if (!name || !config || branch !== name.replaceAll('-', '_')) return false;
  return !Object.hasOwn(config['multi-ecosystem-groups'] ?? {}, name) && !config.updates.some(update => update['multi-ecosystem-group'] === name || Object.hasOwn(update.groups ?? {}, name));
}

/**
 * @param {object[]} pulls open pull requests from the REST API
 * @param {{now?: number, maxOpenDays?: number, maxRebaseBanners?: number, config?: object, onRetired?: (number: number) => void}} [options]
 * @returns {{number: number, url: string, title: string, reasons: string[]}[]}
 */
export function findStuckDependabotPullRequests(pulls, { now = Date.now(), maxOpenDays = MAX_OPEN_DAYS, maxRebaseBanners = MAX_REBASE_BANNERS, config, onRetired } = {}) {
  const stuck = [];
  for (const pull of pulls) {
    if (pull.state !== 'open' || pull.user?.login !== DEPENDABOT_LOGIN) continue;
    const created = Date.parse(pull.created_at);
    if (!Number.isFinite(created)) throw new Error(`Invalid created_at for Dependabot pull request #${pull.number}`);
    const retired = retiredGroup(pull, config);
    if (retired) onRetired?.(pull.number);
    const reasons = [];
    const days = (now - created) / 86_400_000;
    if (!retired && days > maxOpenDays) reasons.push(`open for ${Math.floor(days) === maxOpenDays ? 'over ' : ''}${Math.floor(days)} days (limit ${maxOpenDays})`);
    const banners = String(pull.body || '').split(REBASE_BANNER).length - 1;
    if (banners > maxRebaseBanners) reasons.push(`${banners} unfinished "${REBASE_BANNER}" banners`);
    if (reasons.length) stuck.push({ number: pull.number, url: pull.html_url, title: pull.title, reasons });
  }
  return stuck;
}

export function formatStuckReport(stuck) {
  return [`${stuck.length} Dependabot pull request(s) need review:`, ...stuck.map(pull => `- #${pull.number} ${pull.title}: ${pull.reasons.join('; ')} (${pull.url})`), 'Dependabot defers newer updates within a group while its pull request is open (dependabot/dependabot-core#16791).', 'Merge it if it is still current, otherwise close it so the next run can propose current updates.'].join('\n');
}
