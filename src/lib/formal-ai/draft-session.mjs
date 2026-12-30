import { writeFile } from 'node:fs/promises';

export const DRAFT_SESSION_SCHEMA = 'hive-mind/formal-ai-draft-session/v1';
export const draftSessionReceiptPath = logFile => `${logFile}.outcome.json`;

/** Solve measures changes against the working session baseline before it publishes diagnostics. */
export async function writeDraftSessionReceipt(logFile, { measured, noChanges, terminalState, evidence }) {
  await writeFile(draftSessionReceiptPath(logFile), JSON.stringify({ schema: DRAFT_SESSION_SCHEMA, measured, noChanges, terminalState, evidence }), { mode: 0o644 });
}

export function parseDraftSessionReceipt(text) {
  try {
    const receipt = JSON.parse(text);
    if (receipt?.schema !== DRAFT_SESSION_SCHEMA || typeof receipt.measured !== 'boolean' || typeof receipt.noChanges !== 'boolean') return null;
    if (receipt.terminalState !== null && (typeof receipt.terminalState !== 'string' || !/^[a-z][a-z_]{1,60}$/u.test(receipt.terminalState))) return null;
    return receipt;
  } catch {
    return null;
  }
}

// Older Formal AI backends only print these stops in the agent's text field.
// Call after verifying no changes. Never infer the task verdict from prose.
export function draftPlannerStop(log, target) {
  if (!log || !target) return null;
  const prefix = '"text": "Not completed: ' + target + '. The session stopped at `';
  let state = null;
  for (const line of log.split('\n')) {
    const message = line.replace(/^\[[^\]]*\] \[INFO\] /u, '').trimStart();
    if (!message.startsWith(prefix)) continue;
    const stop = /^(EvidenceCollected|ExternalEvidenceUnavailable|IncompleteSourceObservation|UnresolvedReferences)` and changed no repository file\./u.exec(message.slice(prefix.length));
    if (stop) state = stop[1].replace(/([a-z])([A-Z])/gu, '$1_$2').toLowerCase();
  }
  return state;
}
