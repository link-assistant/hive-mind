// Admit terminal CLI errors and solve's own summary only. The same SQLite
// message on a live_writer WARN is not evidence that it caused the exit.
export function historyFailure(text) {
  for (const raw of text.split('\n')) {
    if (raw.length > 4096) continue;
    const line = raw.replace(/^(?:[\dT:.-]+Z )?(?:\[[\dT:.-]+Z\] )?(?:\[(?:STDERR|ERROR)\] )?(?:❌ )?(?:Codex exited with exit code 1\. )?/u, '');
    if (!/^(?:Error: thread\/(?:resume|start|read): |Codex thread history failed with )/u.test(line) || !/thread history|thread_history_\d+\.sqlite/iu.test(line)) continue;
    if (line.includes('file is not a database')) return 'codex-thread-history-notadb';
    if (line.includes('database disk image is malformed')) return 'codex-thread-history-corrupt';
  }
}

export function historyGuidance(signature) {
  const cause = signature === 'codex-thread-history-notadb' ? 'file is not a database (SQLite 26)' : signature === 'codex-thread-history-corrupt' ? 'database disk image is malformed (SQLite 11)' : null;
  return cause ? `Codex thread history failed with “${cause}”. Stop writers, back up the rollouts and SQLite directory, quarantine the damaged history database with its sidecars and retry resume.` : '';
}
