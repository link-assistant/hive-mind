#!/usr/bin/env node
/** Finite fake gh executable for testing the actual merge boundary. */
import process from 'node:process';
import console from 'node:console';
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.ISSUE_2335_GH_CALLS, `${JSON.stringify(args)}\n`);
const responses = JSON.parse(readFileSync(process.env.ISSUE_2335_GH_FIXTURE, 'utf8'));
if (args[0] === 'pr' && args[1] === 'merge') {
  console.log('fixture merge');
  if (responses.lostReply) process.exitCode = 1;
} else if (args[0] === 'pr' && args[1] === 'view') {
  const pr = responses['repos/' + args[args.indexOf('--repo') + 1] + '/pulls/' + args[2]];
  console.log(JSON.stringify({ number: Number(args[2]), state: 'MERGED', baseRefName: pr.base.ref, headRefOid: pr.head.sha, mergeCommit: { oid: 'b'.repeat(40) }, ...responses.readback }));
} else if (args[0] === 'api' && Object.hasOwn(responses, args[1])) {
  const after = responses.afterMerge;
  const merged = after && Object.hasOwn(after, args[1]) && readFileSync(process.env.ISSUE_2335_GH_CALLS, 'utf8').includes('["pr","merge",');
  console.log(JSON.stringify((merged ? after : responses)[args[1]]));
} else {
  console.error(`Unexpected fixture gh command: ${args.join(' ')}`);
  process.exitCode = 1;
}
