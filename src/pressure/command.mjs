import { spawn } from 'node:child_process';
import { managerExecution, resumeGeneration } from '../recovery/manager-resume.mjs';
import { once } from 'node:events';
import { settlementHealth } from '../codex-state/settlement.mjs';
import { describe, readState, saveState, withCapacity } from './state.mjs';

const [action = 'status', ...args] = process.argv.slice(2);
if (['hold', 'release'].includes(action)) await saveState('operator', { hold: action === 'hold', at: Date.now() });
if (['hold', 'release', 'inspect', 'status', 'plan', 'dry-run', 'verify'].includes(action)) {
  const [state, operator, actions] = await Promise.all(['current', 'operator', 'actions'].map(readState));
  if (action === 'status') console.log(describe(state, true) || 'No measurements. Check host-metrics probe.', operator?.hold ? 'Administrator hold' : '');
  else {
    const { backlog, oldestMs, unavailable } = await settlementHealth();
    console.log(JSON.stringify({ state, operator, actions, sqlite: { backlog, oldestMs, unavailable } }));
  }
} else if (['unpause', 'resume', 'resume-all'].includes(action)) {
  const run = async () => {
    const child = spawn('$', ['--' + action, ...args], { stdio: 'inherit' });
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
    if (action === 'resume' && args.length) args[0] = await managerExecution(args[0]);
    const preview = action === 'resume' && flags.includes('--dry-run');
    const dispatch = action === 'resume' ? () => resumeGeneration({ execution: args[0], manager: true, preview, replacement: separator === -1 ? [] : args.slice(args.indexOf('--') + 1) }, run) : run;
    if (preview) console.log(JSON.stringify(await dispatch()));
    else await withCapacity({ recovery: true, supervised, execution: action === 'resume' ? args[0] : undefined }, dispatch);
  }
} else throw new Error('Use pressure status, inspect, hold, release, plan, dry-run, verify, unpause or resume.');
