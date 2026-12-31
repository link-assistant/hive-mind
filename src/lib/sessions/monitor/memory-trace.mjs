import { captureAttemptLog, uploadAttemptLog } from '../../../recovery/attempt-log.mjs';
import { attachIntermediateSessionLog } from '../kill/recovery.mjs';
import { attachmentStartBytes } from '../recovery-footer.mjs';
import { defaultAttachLog } from './kill-sections.mjs';
import { publishMemoryReports } from '../memory-report.mjs';

// Freeze the partial trace before a replacement can append to it. Upload
// concurrently, but leave every comment edit to the serial monitor pass.
const uploads = new WeakMap();
const captures = new WeakMap();
export async function startMemoryTrace(session, item, options) {
  if (!item || item.suppressed || item.attachment !== 'pending' || uploads.has(item)) return;
  if (!captures.has(item))
    captures.set(
      item,
      prepare(session, item, options).finally(() => captures.delete(item))
    );
  await captures.get(item);
}

async function prepare(session, item, { logPath, attachLog = defaultAttachLog, persist = () => {}, verbose }) {
  async function save() {
    try {
      if ((await persist()) !== false) return true;
    } catch {
      if (verbose) console.warn('[VERBOSE] Memory trace snapshot failed');
    }
    item.pending = true;
    return false;
  }
  if (!item.range && (item.startedAt || session.killRecoverySessionId || (session.memoryReports?.length && session.memoryReports.at(-1) !== item))) {
    item.attachment = 'unavailable';
    await save();
    return;
  }
  if (!item.range && logPath) {
    const range = await captureAttemptLog(logPath, attachmentStartBytes(session));
    if (!range) return;
    item.range = range;
  }
  if (!item.range || !(await save()) || item.suppressed || item.attachment !== 'pending') return;
  const target = item.target || session.resolvedPullRequestUrl;
  if (!target || !item.range || !item.warningUrl?.startsWith(target + '#')) return;
  const range = item.range;
  const upload = attachIntermediateSessionLog({
    attachLogs: true,
    logPath: range.path,
    pullRequestUrl: target,
    attachOptions: { memoryAttachment: true, monitoringContinues: true },
    verbose,
    attachLog: options => uploadAttemptLog(range, options, attachLog),
  })
    .then(result => {
      item.attachment = result.uploaded ? 'published' : 'unavailable';
      if (result.links) item.links = result.links;
      delete item.range;
      return save();
    })
    .finally(() => uploads.delete(item));
  uploads.set(item, upload);
}

export async function finishMemoryTrace(session, options) {
  for (const item of session.memoryReports || []) {
    await startMemoryTrace(session, item, options);
    await uploads.get(item);
  }
  return publishMemoryReports(session, options);
}
