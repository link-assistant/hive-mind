import { stripSessionLogPrefix } from '../runtime/child-exit.mjs';
import { taskLink } from './task-target.mjs';

// Only producer records from this execution. Never search an agent transcript
// for an arbitrary issue or PR URL, including quoted output of another solve.
export function discoverTaskLinks(text, context) {
  const links = {};
  const accept = (url, type) => {
    const link = taskLink(url);
    if (link?.type !== type || !context?.owner || !context?.repo) return;
    if ((context.provider || 'github') !== (link.provider || 'github')) return;
    if (context.owner.toLowerCase() !== link.owner.toLowerCase() || context.repo.toLowerCase() !== link.repo.toLowerCase()) return;
    links[type === 'issue' ? 'issueUrl' : 'prUrl'] ??= link.normalized;
  };
  for (const raw of text.split('\n')) {
    const line = stripSessionLogPrefix(raw).replace(/^\[STDOUT\]\s*/, '');
    const issue = /^(?:✅\s*)?(?:(?:Created|Reused) combined issue|(?:Final )?Issue URL):\s+(https:\/\/\S+)/i.exec(line);
    const pr = /^(?:📍\s*)?(?:Found )?PR URL:\s+(https:\/\/\S+)/.exec(line);
    if (issue) accept(issue[1], 'issue');
    if (pr) accept(pr[1], 'pull');
    const record = /^\[HIVE-MIND (?:FIX|SOLVE)\] (\{.*\})$/.exec(line);
    if (record) {
      let data;
      try {
        data = JSON.parse(record[1]);
      } catch {
        continue;
      }
      accept(data.issueUrl, 'issue');
      accept(data.prUrl || data.pullRequestUrl, 'pull');
    }
    if (links.issueUrl && links.prUrl) break;
  }
  return links;
}
