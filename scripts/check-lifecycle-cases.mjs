// A total alone lets an unrelated passing test conceal a removed contract.
// Match top-level TAP results only. Skips and TODOs have directive suffixes.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultModels } from '../src/models/catalog.mjs';
import { protocols } from '../src/lib/telegram/state/adapters.mjs';

export const requiredCases = [
  ...JSON.parse(readFileSync(new URL('./network-baseline.json', import.meta.url), 'utf8')),
  'a permanent verification denial parks the operation without assuming the write failed',
  'cancellation during a write preserves an uncertain effect until verified',
  ...['github.com', 'gitlab.com', 'bitbucket.org'].map(host => host + ' keeps a lost task issue result uncertain after permanent verification denial'),
  'only the exact opening task card or its actual formatting fallback can own later edits',
  'the first queued card cannot split on either long text or the formatting warning',
  ...['solve', 'fix'].map(command => command + ' progress uses one verified business card even for a long info block'),
  'oversized and Markdown-refused task outcomes only edit the original command reply',
  'Telegram acknowledgement without the complete rendered text and link is insufficient',
  'a direct recovery edit must return the rendered card before it can be latched',
  'a failed stop lookup is different from absence and cannot select a replacement queue item',
  'a failed stop acknowledgement cannot strand other matching attempts',
  'every registered host, solve tool, adapter and backend returns a complete lifecycle contract',
  'all registered Telegram transports have explicit contracts',
  'stale direct reply cannot bind a recipient acknowledgement or trigger reminders',
  ...Object.keys(protocols)
    .filter(kind => protocols[kind] !== 'bot')
    .map(kind => kind + ' keeps contradictory content unresolved without replaying or advancing'),
  'remaining repair budget and a prior dependency error survive interruption',
  ...['ci-cd after ci', 'update-all-dependencies after ci', 'all after solve-1', 'all after ack-2', 'all after solve-3'].map(step => 'retained /fix --' + step),
  ...Object.keys(defaultModels).map(tool => tool + ' native observation and commander stream retain typed sleep until the matching result'),
  ...['github', 'gitlab', 'bitbucket'].map(provider => provider + ' uses one journal owner across throttling, truncated creation and delayed native issue readback'),
  ...Object.entries(protocols).flatMap(([kind, protocol]) => (protocol === 'bot' ? [kind + ' uses the bound Bot API adapter for both capture and replies and refuses transport drift'] : [kind + ' preserves native identity and verifies interrupted writes before proceeding to the next part', kind + ' commits incoming pages before cursor advancement and retries only unresolved effects'])),
];

export function verifyLifecycle(tap) {
  const passed = new Map();
  for (const line of tap.split(/\r?\n/)) {
    const name = /^ok \d+ - (.+)$/.exec(line)?.[1];
    if (name) passed.set(name, (passed.get(name) ?? 0) + 1);
  }
  const missing = requiredCases.filter(name => passed.get(name) !== 1);
  if (missing.length) throw new Error('Expected exactly one passing result for ' + missing.join(', '));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) verifyLifecycle(readFileSync(process.argv[2], 'utf8'));
