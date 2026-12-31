import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, readState, saveState, withCapacity } from './state.mjs';

const [action = 'status', ...args] = process.argv.slice(2);
if (['hold', 'release'].includes(action)) await saveState('operator', { hold: action === 'hold', at: Date.now() });
if (['hold', 'release', 'inspect', 'status', 'plan', 'dry-run', 'verify'].includes(action)) {
  const [state, operator, actions] = await Promise.all(['current', 'operator', 'actions'].map(readState));
  if (action === 'status') console.log(describe(state, true) || 'No measurements. Check host-metrics probe.', operator?.hold ? 'Administrator hold' : '');
  else console.log(JSON.stringify({ state, operator, actions }));
} else if (['unpause', 'resume', 'resume-all'].includes(action)) {
  const run = async () => {
    const child = spawn('$', ['--' + action, ...args], { stdio: 'inherit' });
    const [code] = await once(child, 'exit');
    process.exitCode = code ?? 1;
  };
  if (args.includes('--help') || args.includes('-h')) await run();
  else await withCapacity({ recovery: true }, run);
} else throw new Error('Use pressure status, inspect, hold, release, plan, dry-run, verify, unpause or resume.');
