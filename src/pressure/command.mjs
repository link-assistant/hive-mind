import { spawn } from 'node:child_process';
import { managerExecution, resumeGeneration } from '../recovery/manager-resume.mjs';
import { once } from 'node:events';
import { settlementHealth } from '../codex-state/settlement.mjs';
import { describe, readState, withCapacity } from './state.mjs';

import { retainedEnvironment } from '../lib/docker/isolation/resume.mjs';
import { taskUuidPattern } from '../lib/cli/tasks/launch-failure.mjs';
import { guardedUnpause, livePlan, setHold } from './verification.mjs';

const [action = 'status', ...args] = process.argv.slice(2);
if (['hold', 'release'].includes(action)) {
  if (args.length > 1) throw new Error('Expected at most one execution.');
  await setHold(action === 'hold', args.length ? await managerExecution(args[0]) : undefined);
}
if (['hold', 'release', 'inspect', 'status', 'plan', 'dry-run', 'verify'].includes(action)) {
  const [state, operator, actions, owners] = await Promise.all(['current', 'operator', 'actions', 'owners'].map(readState));
  if (action === 'status') console.log(describe(state, true, Date.now(), operator?.hold) || 'No measurements. Check host-metrics probe.');
  else {
    const { backlog, oldestMs, unavailable } = await settlementHealth();
    const live = ['plan', 'dry-run', 'verify'].includes(action) ? await livePlan() : undefined;
    console.log(JSON.stringify({ state, operator, actions, owners, sqlite: { backlog, oldestMs, unavailable }, ...live }));
    if (action === 'verify' && !live.verified) process.exitCode = 1;
  }
} else if (['unpause', 'resume', 'resume-all'].includes(action)) {
  const run = async source => {
    const env = source ? retainedEnvironment(source.name, source.execution) : process.env;
    if (action === 'resume' && !args.includes('--dry-run')) await (await import('../lib/queue/dispatch.mjs')).checkDispatch(undefined, true);
    const child = spawn('$', ['--' + action, ...args], { stdio: 'inherit', env });
    const [code] = await once(child, 'exit');
    process.exitCode = code ?? 1;
    return { success: code === 0 };
  };
  const separator = args.indexOf('--');
  const flags = separator === -1 ? args : args.slice(0, separator);
  // --resume-all only reattaches watchers, including during a capacity hold.
  if (action === 'resume-all' || flags.includes('--help') || flags.includes('-h')) await run();
  else {
    const supervised = flags.includes('--supervised');
    if (supervised) {
      args.splice(args.indexOf('--supervised'), 1);
      console.error('Supervised recovery skips the stable window and recovery floor. Verify the physical host independently.');
      console.error(describe(await readState('current'), true));
    }
    if (!args.length) throw new Error('Specify a task.');
    args[0] = await managerExecution(args[0]);
    const preview = action === 'resume' && flags.includes('--dry-run');
    const dispatch = action === 'resume' ? () => resumeGeneration({ execution: args[0], manager: true, preview, replacement: separator === -1 ? [] : args.slice(args.indexOf('--') + 1) }, run) : run;
    if (action === 'unpause') await guardedUnpause(args[0], run, { supervised });
    else if (preview) console.log(JSON.stringify(await dispatch()));
    else
      await withCapacity({ recovery: true, supervised, execution: args[0] }, async () => {
        if (!taskUuidPattern.test(args[0]) && !(await readState('current'))) return run();
        return dispatch();
      });
  }
} else throw new Error('Use pressure status, inspect, hold, release, plan, dry-run, verify, unpause or resume.');
