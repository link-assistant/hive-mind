import { confirmedRemoval } from './receipt.mjs';
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { readRecord } from '../recovery/evidence-file.mjs';
import { codexStatePaths } from './shared.mjs';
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
  const inventory = async identities => {
    const status = await settlementHealth(homeDir, new Set(), identities);
    if (status.unavailable) throw new Error('Codex SQLite inventory unavailable');
    return status.forks.filter(item => !selected || selected.has(item.sessionId));
  };
  const identities = new Map();
  const before = await inventory(identities);
  const missing = [],
    alreadySettled = [];
  for (const id of positionals) {
    if (before.some(row => row.sessionId === id)) continue;
    if (await confirmedRemoval(codexStatePaths(homeDir).sqlite, id)) alreadySettled.push(id);
    else missing.push(id);
  }
  const blocked = await barrier();
  if (!values.apply || blocked || missing.length) return { applied: false, blocked, missing, before, ...(alreadySettled.length && { alreadySettled }) };
  const startedAt = Date.now();
  const eligible = before.filter(item => !['unreadable', 'exhausted', 'quarantined'].includes(item.status) && !(item.retryAt > startedAt)).map(item => item.sessionId);
  if (values.limit) eligible.splice(limit);
  // Visit the initial snapshot once in bounded batches. A directory created
  // after inspection must wait for a separate pass.
  for (let i = 0; i < eligible.length; i += limit) {
    if (await barrier()) break;
    await settleRemovedForks({ homeDir, runnerProvider, selected: new Set(eligible.slice(i, i + limit)), limit, identities });
  }
  const after = await inventory();
  const absentAfter = before.filter(item => !after.some(row => row.sessionId === item.sessionId)).map(row => row.sessionId);
  const verified = [...alreadySettled];
  for (const sessionId of absentAfter) {
    const fork = identities.get(sessionId);
    if (!fork || !eligible.includes(sessionId)) continue;
    const file = join(codexStatePaths(homeDir).sqlite, '.maintenance', 'settled', sessionId + '.json');
    const receipt = await readRecord(file).catch(() => null);
    if (receipt?.sessionId === sessionId && receipt.dev === fork.dev && receipt.ino === fork.ino && receipt.verifiedAt >= startedAt && receipt.verifiedAt <= Date.now() && ['merged', 'unchanged'].includes(receipt.outcome)) verified.push(sessionId);
  }
  const unverified = before.map(item => item.sessionId).filter(id => !verified.includes(id));
  return { applied: !unverified.length, before, after, absentAfter, verified, unverified };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await reconcile(process.argv.slice(2));
  console.log(JSON.stringify(result));
  if (process.argv.includes('--apply') && !result.applied) process.exitCode = 1;
}
