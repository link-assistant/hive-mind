import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { settleRemovedForks } from '../lib/docker/isolation/failed-launch-cleanup.mjs';
import { settlementHealth } from './settlement.mjs';
import { barrier } from '../pressure/state.mjs';

export async function reconcile(args, { homeDir = homedir(), runnerProvider = () => import('../lib/docker/isolation/index.mjs') } = {}) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { all: { type: 'boolean' }, apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, limit: { type: 'string' } } });
  const limit = Number(values.limit || '8');
  if ((values.apply && values['dry-run']) || (values.all && positionals.length) || (values.apply && !values.all && !positionals.length) || !Number.isInteger(limit) || limit < 1 || limit > 128 || positionals.some(id => !/^[\w][\w.-]{0,127}$/.test(id))) throw new Error('Use sqlite-reconcile [--dry-run | --apply] [--all | SESSION ...] [--limit 1..128]');
  const selected = positionals.length ? new Set(positionals) : null;
  const inventory = async () => {
    const status = await settlementHealth(homeDir);
    if (status.unavailable) throw new Error('Codex SQLite inventory unavailable');
    return status.forks.filter(item => !selected || selected.has(item.sessionId));
  };
  const before = await inventory();
  const missing = positionals.filter(id => !before.some(row => row.sessionId === id));
  const blocked = await barrier();
  if (!values.apply || blocked || missing.length) return { applied: false, blocked, missing, before };
  await settleRemovedForks({ homeDir, runnerProvider, selected, limit });
  const after = await inventory();
  return { applied: true, before, after, absentAfter: before.filter(item => !after.some(row => row.sessionId === item.sessionId)).map(row => row.sessionId) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await reconcile(process.argv.slice(2));
  console.log(JSON.stringify(result));
  if (process.argv.includes('--apply') && !result.applied) process.exitCode = 1;
}
