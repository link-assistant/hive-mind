import { captureAttemptLog, uploadAttemptLog } from '../../../recovery/attempt-log.mjs';
import { attachIntermediateSessionLog } from '../kill/recovery.mjs';
import { sessionLogStartBytes } from '../recovery-footer.mjs';
import { defaultAttachLog } from './kill-sections.mjs';
import { publishMemoryReports } from '../memory-report.mjs';

// Freeze the partial trace before a replacement can append to it. Upload
// concurrently, but leave every comment edit to the serial monitor pass.
const uploads = new WeakMap();
export async function startMemoryTrace(session, item, { logPath, attachLog = defaultAttachLog, persist, verbose }) {
  if (!item || item.suppressed || item.attachment !== 'pending' || uploads.has(item)) return;
  if (!item.range && logPath) {
    const range = await captureAttemptLog(logPath, sessionLogStartBytes(session));
    if (range) {
      item.range = range;
      persist();
    }
  }
  const target = item.target || session.resolvedPullRequestUrl;
  if (!target || !item.range || !item.warningUrl) return;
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
      persist();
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
