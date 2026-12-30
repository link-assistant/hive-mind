import { cgroupBudget } from '../../../cli/solve/cgroup-budget.mjs';
import { describeProcesses } from '../../../cli/solve/process-memory.mjs';
import { historyFailure, historyGuidance } from '../../../../codex-state/failure.mjs';
import { promptText } from '../../../prompts/prompt-text.mjs';
/** Process-level diagnostics when Codex cannot emit a protocol error. */
import { constants } from 'node:os';

/** Stop Codex and any tool subprocesses in their own PTY or process group. */
export async function abortCodexCommand(command) {
  const pid = command.pid;
  if (Number.isSafeInteger(pid) && pid > 1) {
    if (process.platform === 'linux') {
      const { listProcessRecords, signalProcessTree } = await import('../../../cli/cleanup/os.mjs');
      // Take the snapshot while the runner still owns its descendants. After
      // the stream closes, detached children can already have been reparented.
      signalProcessTree(pid, listProcessRecords({ includeMetadata: false }), { signal: 'SIGKILL' });
    }
    if (process.platform !== 'win32') {
      // The command-stream shell's group can still exist after the shell exits.
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // The group may already be gone. The runner also handles direct PIDs.
      }
    }
  }
  command.kill?.('SIGKILL');
  if (pid) await command.waitForExit?.();
}

export function normalizeCodexExit({ code, signal = null }) {
  const signalNumber = constants.signals[signal];
  const exitCode = signalNumber ? 128 + signalNumber : Number.isInteger(code) ? code : 1;
  const inferredSignal = Object.entries(constants.signals).find(([, number]) => exitCode === 128 + number)?.[0];
  return { exitCode, signal: signal || inferredSignal || null };
}

/** Only plain CLI/shell errors, never JSON or timestamped tool telemetry. */
export function findCodexStderrError(output, previous = null) {
  for (const line of output.split('\n')) {
    const text = line.trim();
    if (/^(?:error:|fatal:|(?:\/\S*\/)?(?:ba)?sh:\s)/i.test(text)) previous = text.slice(0, 1024);
  }
  return previous;
}

const gib = bytes => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
const finiteLimit = snapshot => Number.isFinite(snapshot?.limitBytes) && snapshot.limitBytes > 0;

export function buildCodexMemoryBudgetPrompt(snapshot) {
  const { limitBytes, currentBytes, headroom } = cgroupBudget(snapshot);
  if (!limitBytes) return '';
  const current = headroom !== null ? promptText('prompt.templates.codex-process-exit.buildCodexMemoryBudgetPrompt.text1', { value1: String(gib(currentBytes)), value2: String(gib(headroom)) }) : '';
  return promptText('prompt.templates.codex-process-exit.buildCodexMemoryBudgetPrompt.text2', { value1: String(gib(limitBytes)), value2: String(limitBytes), current: String(current) });
}

export function buildCodexProcessFailure({ exitCode, signal = null, stderrError = null, before = null, after = null, lastSample = null }) {
  const comparable = before?.path && after && before.version === after.version && before.path === after.path && Number.isFinite(before.oomKills) && Number.isFinite(after.oomKills);
  const oomKillDelta = comparable ? Math.max(0, after.oomKills - before.oomKills) : null;
  let message = `Codex exited with exit code ${exitCode}${signal ? ` (${signal})` : ''}.`;
  if (signal === 'SIGKILL') {
    if (oomKillDelta > 0) {
      message += ' Codex was likely killed by the OOM killer' + (finiteLimit(after) ? ' at the container memory limit (' + gib(after.limitBytes) + ')' : '') + '. The cgroup recorded ' + oomKillDelta + ' OOM kill' + (oomKillDelta === 1 ? '' : 's') + ' during this attempt. The counter alone cannot identify the victim.';
    } else {
      message += ' The kill cause is unknown. No fresh cgroup OOM evidence is available. Check container and kernel logs.';
    }
    const sample = lastSample || after;
    if (sample) message += ' ' + (lastSample ? 'Last live sample' : 'After exit') + (sample.at ? ' at ' + sample.at : '') + ': memory.current=' + (sample.currentBytes ?? 'unavailable') + ', memory.peak=' + (sample.peakBytes ?? 'unavailable') + ' (bytes).';
    if (sample?.topProcesses?.length) message += ' Top processes by RSS: ' + describeProcesses(sample.topProcesses) + '.';
  } else if (signal === 'SIGINT') {
    message += ' The process was interrupted (CTRL+C).';
  } else if (stderrError) {
    message += ` ${historyGuidance(historyFailure(stderrError)) || stderrError}`;
  }
  return { hasError: true, message, exitCode, signal, oomKillDelta, cgroupMemory: { before, after, ...(lastSample && { lastSample }) }, events: [{ type: 'process_exit', message }], ignoredEvents: [], counts: { item: 0, turn: 0, stream: 0 } };
}
