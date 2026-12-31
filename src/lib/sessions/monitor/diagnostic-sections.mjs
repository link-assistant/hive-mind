import fs from 'fs/promises';
import { readLogMarkerLines, readLogTextBounded } from '../../logging/bounded-read.mjs';

/** Marker prefix parsed by `parseDiskMarkers` (issue #1945/#1988), used to collect just those lines. */
const DISK_MARKER_LINE_RE = /📊 \[DISK\] /;
/**
 * Issue #1945/#1988: Parse `📊 [DISK]` repository-size checkpoint markers out
 * of the captured solve log, optionally add docker writable-layer sizes, and
 * build the Telegram extraSection. Returns an empty string if there is no
 * repository or docker filesystem data to show.
 */
export async function buildDiskDiagnosticsExtraSection(logPath, { minByteOffset = 0, verbose = false, readFile = fs.readFile, isolationBackend = null, containerFilesystemStartBytes = null, containerFilesystemAfterBytes = null } = {}) {
  if (!logPath && !Number.isFinite(containerFilesystemStartBytes) && !Number.isFinite(containerFilesystemAfterBytes)) return '';
  try {
    const diskLib = await import('../../cli/solve/disk-diagnostics.mjs');
    let logText = '';
    if (logPath) {
      try {
        // Issue #2189: `parseDiskMarkers` only ever looks at `📊 [DISK]` lines,
        // so collect those lines instead of the whole transcript. Cost is one
        // chunk plus a few kilobytes of markers, whatever the log's size.
        logText = await readLogMarkerLines(logPath, DISK_MARKER_LINE_RE, { readFile, minByteOffset, verbose });
      } catch (readError) {
        if (verbose) {
          console.log(`[VERBOSE] Could not read session log ${logPath} for disk diagnostics: ${readError?.message || readError}`);
        }
      }
    }
    const parsed = diskLib.parseDiskMarkers(logText);
    if (!parsed.afterClone && !parsed.afterAgent && !Number.isFinite(containerFilesystemStartBytes) && !Number.isFinite(containerFilesystemAfterBytes)) return '';
    return diskLib.formatDiskDiagnosticsBlock(parsed, {
      isolationBackend,
      containerFilesystemStartBytes,
      containerFilesystemAfterBytes,
    });
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not inspect session log ${logPath} for disk diagnostics: ${error?.message || error}`);
    }
    return '';
  }
}
/**
 * Issue #2161/#2267: Replay the subscription/access report from a failed solve
 * into the Telegram completion message. Successful sessions are never scanned:
 * their transcript may quote an older run's provider error.
 */
export async function buildSubscriptionBlockedExtraSection(logPath, { minByteOffset = 0, verbose = false, readFile = fs.readFile, locale = null, outcome = null, expectedTool = null } = {}) {
  if (!logPath) return '';
  if (outcome && outcome.failed !== true) return '';
  try {
    let logText = '';
    try {
      // Issue #2189: the blocked report is printed as the run stops, so the
      // bounded head+tail excerpt always contains it; the middle of a multi-
      // gigabyte transcript never has to be resident to find it.
      logText = await readLogTextBounded(logPath, { readFile, minByteOffset, verbose });
    } catch (readError) {
      if (verbose) {
        console.log(`[VERBOSE] Could not read session log ${logPath} for subscription block: ${readError?.message || readError}`);
      }
      return '';
    }
    const telegramLib = await import('../../telegram/subscription-block-telegram.mjs');
    const parsed = telegramLib.parseSubscriptionBlockFromLog(logText, { expectedTool });
    if (parsed) return telegramLib.formatSubscriptionBlockedSection(parsed, { locale });
    if (expectedTool && expectedTool.toLowerCase() !== 'codex') return '';
    const { historyGuidance, historyFailure } = await import('../../../codex-state/failure.mjs');
    return historyGuidance(historyFailure(logText));
  } catch (error) {
    if (verbose) {
      console.log(`[VERBOSE] Could not build subscription block section for ${logPath}: ${error?.message || error}`);
    }
    return '';
  }
}
