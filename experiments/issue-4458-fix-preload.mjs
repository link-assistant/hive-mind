// Offline CLI fixture. Simulate a repair, an updater that finds nothing
// left to change, and a post-update regression requiring a second repair.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';

let solves = 0;
function github([action, path]) {
  if (action === 'issue' && path === 'create') return 'https://github.com/fixture/project/issues/' + (solves + 1);
  if (action === 'pr' && path === 'list') return [];
  if (action !== 'api') throw new Error('Unexpected fixture action ' + action);
  if (path === 'repos/fixture/project') return 'main';
  if (path === 'graphql') return { data: { repository: { issueTypes: null } } };
  if (path === '-X') return { items: [] };
  if (path.includes('/issues?')) return [];
  if (path.endsWith('/languages')) return { JavaScript: 100 };
  if (path.endsWith('/commits/main')) return { sha: 'head' + solves };
  if (path.includes('/git/trees/')) return { files: ['package.json'] };
  if (path.includes('/actions/workflows?')) return [{ workflows: [{ id: 1, state: 'active' }] }];
  if (path.includes('/check-runs?')) return [{ total_count: 0, check_runs: [] }];
  if (path.includes('/status?')) return [{ sha: 'head' + solves, total_count: 0, statuses: [] }];
  if (path.includes('/runs?')) return { workflow_runs: [{ id: 11, workflow_id: 1, name: 'Build', head_branch: 'main', head_sha: 'head' + solves, status: 'completed', conclusion: solves % 2 ? 'success' : 'failure' }] };
  throw new Error('Unexpected fixture endpoint ' + path);
}

childProcess.spawn = (command, args) => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  process.nextTick(() => {
    if (command === process.execPath && args[0].endsWith('solve.mjs')) {
      solves++;
      console.log('Fixture solve ' + solves + ': ' + args.slice(1).join(' '));
      child.emit('close', solves === 2 ? 5 : 0);
      return;
    }
    if (command !== 'gh') throw new Error('Unexpected fixture command ' + command);
    const data = github(args);
    child.stdout.emit('data', typeof data === 'string' ? data : JSON.stringify(data));
    child.emit('close', 0);
  });
  return child;
};
syncBuiltinESMExports();
