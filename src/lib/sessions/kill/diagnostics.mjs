/**
 * Kill-cause diagnostics for work sessions (issue #2134).
 *
 * "Work session killed — out of memory **or** forced kill (SIGKILL)" was as much
 * as Hive Mind could say, because nothing ever looked at the machine state — even
 * though every ingredient was already being collected and thrown away:
 *
 *   - `src/lib/cli/solve/resource-sampling.mjs` writes `📈 [RESOURCES]` markers
 *     (memory available/total, disk used percent) into every session log;
 *   - the bot records the same snapshot every heartbeat;
 *   - on Linux the kernel exposes the ground truth in
 *     `/sys/fs/cgroup/memory.events` (`oom`, `oom_kill`), `/proc/meminfo`,
 *     `/proc/pressure/memory` and the OOM killer's `dmesg` lines, which name the
 *     exact victim process.
 *
 * This module turns those into ONE explicit verdict — out of memory / disk full /
 * forced kill — with the evidence that produced it, so both the Telegram message
 * and the pull-request notice can say what actually happened. Every probe is
 * injectable and never throws: a diagnosis is a best-effort enrichment, never a
 * reason to fail a completion notification.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2134
 */

import { describeExitSignal } from '../status.mjs';
import { hasKills } from '../../../recovery/oom.mjs';
import fsPromises from 'fs/promises';
import { exec as execCallback } from 'child_process';
import { promisify } from 'util';
import { t } from '../../i18n/i18n.mjs';
import { formatBytes, formatHeapUsage, parseResourceMarkers } from '../../cli/solve/resource-sampling.mjs';
import { readExitMarkers, findFatalMemoryMarker, isQuotedMemoryReason, stripSessionLogPrefix } from '../../runtime/child-exit.mjs';
import { readLogTextBounded } from '../../logging/bounded-read.mjs';
import { describeSolveProgressForDiagnostics, parseSolveProgressEvent } from '../../cli/solve/progress.mjs'; // Issue #4091

const exec = promisify(execCallback);

export const KILL_CAUSE_OUT_OF_MEMORY = 'out-of-memory';
export const KILL_CAUSE_DISK_QUOTA = 'disk-quota';
export const KILL_CAUSE_DISK_FULL = 'disk-full';
export const KILL_CAUSE_FORCED_KILL = 'forced-kill';
export const KILL_CAUSE_UNKNOWN = 'unknown';

/** Memory is considered exhausted below this share of total RAM still available. */
export const MEMORY_EXHAUSTED_AVAILABLE_RATIO = 0.1;
/**
 * How much of a session log the kill diagnosis is allowed to read (issue #2189).
 * Split head/tail by {@link readLogTextBounded}: 512 KiB of the beginning and
 * 512 KiB of the end, which covers both the resource markers and the fatal exit.
 */
export const KILL_DIAGNOSTICS_LOG_BYTES = 1024 * 1024;
/**
 * A V8 heap this far into its own limit counts as memory exhaustion on its own
 * (issue #2189). The runtime aborts with "Reached heap limit" while the machine
 * still reports gigabytes free, so the host-memory ratio above never fires; the
 * heap markers are the only in-band signal, and the last one written before the
 * abort is typically already deep in the red.
 */
export const HEAP_EXHAUSTED_PERCENT = 90;

/**
 * Prefix start-command 0.33.0 puts on every `exitReason` that reports memory
 * exhaustion, whatever the mechanism — `memory-exhaustion (v8-heap-limit)`,
 * `memory-exhaustion (kernel-oom-killer)`, `memory-exhaustion (go-runtime)`,
 * `memory-exhaustion (allocation-failure)`. Matching the prefix rather than the
 * exact strings means a new upstream mechanism is classified correctly without
 * a Hive Mind release. See link-foundation/start#164 and #165.
 */
export const UPSTREAM_MEMORY_EXHAUSTION_PREFIX = 'memory-exhaustion';

/**
 * Issue #2498: start-command (<= 0.35.1) also reports memory exhaustion for any
 * non-zero exit when Docker's sticky `State.OOMKilled` flag is set — even exit 1
 * of a main process that outlived an OOM-killed child. That report is the
 * container flag restated, not separate evidence, so it is recognised by its
 * mechanism and reason and folded into `oomKilled`. Reported upstream as
 * link-foundation/start#180.
 */
export const UPSTREAM_CONTAINER_FLAG_MECHANISM = 'cgroup-oom-killer';
export const UPSTREAM_CONTAINER_FLAG_REASON = 'Docker reported State.OOMKilled=true';

/** Disk is considered full at or above this used percentage… */
export const DISK_FULL_USED_PERCENT = 95;
/** …or below this much free space, whichever triggers first. */
export const DISK_FULL_AVAILABLE_BYTES = 512 * 1024 * 1024;

function text(locale, key, fallback, params = {}) {
  if (!locale) return fallback;
  return t(key, params, { locale });
}

function finite(value) {
  return Number.isFinite(value) ? value : null;
}

function describeCgroupMemory(cgroup) {
  if (!cgroup) return null;
  const current = finite(cgroup.currentBytes);
  const limit = finite(cgroup.limitBytes);
  const peak = finite(cgroup.peakBytes);
  const kills = finite(cgroup.oomKills);
  const events = finite(cgroup.oomEvents);
  const parts = [];
  if (current !== null) parts.push(`${formatBytes(current)} used`);
  if (limit !== null) parts.push(`${formatBytes(limit)} limit`);
  if (peak !== null) parts.push(`peak ${formatBytes(peak)}`);
  if (kills !== null) parts.push(`${kills} process(es) killed by the OOM killer`);
  // oom counts allocation failures at the limit; oom_kill counts processes.
  // They are different units: a single group OOM can kill several processes.
  if (events !== null) parts.push(`memory.events oom=${events}`);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * The most recent `📈 [RESOURCES]` marker that carries usable memory data —
 * i.e. the closest reading to the moment the session died.
 *
 * @param {{markers: Array}|null} parsed - Output of parseResourceMarkers()
 * @returns {Object|null}
 */
export function selectLastMemoryResourceMarker(parsed) {
  const markers = Array.isArray(parsed?.markers) ? parsed.markers : [];
  for (let i = markers.length - 1; i >= 0; i--) {
    if (finite(markers[i]?.memory?.availableBytes) !== null) return markers[i];
  }
  return null;
}

/**
 * The most recent marker that carries a V8 heap reading (issue #2189). Older
 * logs have none — the heap fields were added with this fix — so every caller
 * must tolerate `null`.
 *
 * @param {{markers: Array}|null} parsed
 * @returns {Object|null}
 */
export function selectLastHeapResourceMarker(parsed) {
  const markers = Array.isArray(parsed?.markers) ? parsed.markers : [];
  for (let i = markers.length - 1; i >= 0; i--) {
    if (finite(markers[i]?.memory?.processHeapUsedBytes) !== null) return markers[i];
  }
  return null;
}

/**
 * The most recent marker that carries the session's own cgroup memory reading
 * (issue #2498). Markers written before that field existed have none.
 *
 * @param {{markers: Array}|null} parsed
 * @returns {Object|null}
 */
export function selectLastCgroupResourceMarker(parsed) {
  const markers = Array.isArray(parsed?.markers) ? parsed.markers : [];
  for (let i = markers.length - 1; i >= 0; i--) {
    if (markers[i]?.cgroupMemory) return markers[i];
  }
  return null;
}

/**
 * The most recent marker that carries usable disk data.
 *
 * @param {{markers: Array}|null} parsed
 * @returns {Object|null}
 */
export function selectLastDiskResourceMarker(parsed) {
  const markers = Array.isArray(parsed?.markers) ? parsed.markers : [];
  for (let i = markers.length - 1; i >= 0; i--) {
    if (finite(markers[i]?.disk?.usedPercent) !== null || finite(markers[i]?.disk?.availableBytes) !== null) return markers[i];
  }
  return null;
}

function parseCgroupKeyedFile(content) {
  const out = {};
  for (const line of String(content || '').split(/\r?\n/)) {
    const match = /^(\S+)\s+(\d+)$/.exec(line.trim());
    if (match) out[match[1]] = Number(match[2]);
  }
  return out;
}

function parseMeminfo(content) {
  const fields = {};
  for (const line of String(content || '').split(/\r?\n/)) {
    const match = /^(\w+):\s+(\d+)\s*kB$/.exec(line.trim());
    if (match) fields[match[1]] = Number(match[2]) * 1024;
  }
  return {
    totalBytes: finite(fields.MemTotal),
    availableBytes: finite(fields.MemAvailable),
    swapTotalBytes: finite(fields.SwapTotal),
    swapFreeBytes: finite(fields.SwapFree),
  };
}

/**
 * Parse the kernel OOM killer's own report out of `dmesg` output. Both the
 * modern `oom-kill:...,task=<comm>,pid=<pid>` summary and the classic
 * `Killed process <pid> (<comm>)` line are recognised, because which one appears
 * depends on the kernel version.
 *
 * @param {string} dmesgText
 * @returns {Array<{pid: number|null, comm: string|null, line: string}>}
 */
export function parseOomVictims(dmesgText) {
  const victims = [];
  for (const line of String(dmesgText || '').split(/\r?\n/)) {
    const killed = /Killed process (\d+)\s+\(([^)]+)\)/.exec(line);
    if (killed) {
      victims.push({ pid: Number(killed[1]), comm: killed[2], line: line.trim() });
      continue;
    }
    const oomKill = /oom-kill:.*?task=([^,\s]+).*?pid=(\d+)/.exec(line);
    if (oomKill) {
      victims.push({ pid: Number(oomKill[2]), comm: oomKill[1], line: line.trim() });
    }
  }
  return victims;
}

/**
 * Read every kernel-side kill signal this machine exposes. Linux-only in
 * practice; on other platforms (or in a sandbox where the files are not
 * readable) the corresponding fields stay null and the reason is recorded in
 * `errors` so a `--verbose` run can show why a diagnosis was thin (R8/#2134).
 *
 * @param {Object} [options]
 * @param {Function} [options.readFile] - Injectable fs.promises.readFile
 * @param {Function} [options.execImpl] - Injectable promisified exec (for dmesg)
 * @param {boolean} [options.verbose]
 * @param {boolean} [options.includeDmesg=true]
 * @returns {Promise<Object>} System diagnostics (never throws)
 */
export async function collectSystemKillDiagnostics({ readFile = fsPromises.readFile, execImpl = exec, verbose = false, includeDmesg = true, cgroupPath = '/sys/fs/cgroup' } = {}) {
  const result = { cgroup: { oom: null, oomKill: null, maxBytes: null, currentBytes: null }, memory: { totalBytes: null, availableBytes: null, swapTotalBytes: null, swapFreeBytes: null }, pressure: null, victims: [], errors: [] };

  const readOptional = async (file, label) => {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      result.errors.push(`${label}: ${error?.message || error}`);
      if (verbose) console.log(`[VERBOSE] kill-diagnostics: could not read ${file}: ${error?.message || error}`);
      return null;
    }
  };

  const events = await readOptional(`${cgroupPath}/memory.events`, 'cgroup memory.events');
  if (events) {
    const parsed = parseCgroupKeyedFile(events);
    result.cgroup.oom = finite(parsed.oom);
    result.cgroup.oomKill = finite(parsed.oom_kill);
  }
  const max = await readOptional(`${cgroupPath}/memory.max`, 'cgroup memory.max');
  if (max) {
    const trimmed = max.trim();
    result.cgroup.maxBytes = trimmed === 'max' ? null : finite(Number(trimmed));
  }
  const current = await readOptional(`${cgroupPath}/memory.current`, 'cgroup memory.current');
  if (current) result.cgroup.currentBytes = finite(Number(current.trim()));

  const meminfo = await readOptional('/proc/meminfo', '/proc/meminfo');
  if (meminfo) result.memory = parseMeminfo(meminfo);

  const pressure = await readOptional('/proc/pressure/memory', '/proc/pressure/memory');
  if (pressure) result.pressure = pressure.trim().split(/\r?\n/)[0] || null;

  if (includeDmesg) {
    try {
      const { stdout } = await execImpl('dmesg -T 2>/dev/null | grep -iE "out of memory|oom-kill|killed process" | tail -20', { timeout: 10000, maxBuffer: 1024 * 1024 });
      result.victims = parseOomVictims(stdout);
    } catch (error) {
      // A non-root container usually cannot read the kernel ring buffer, and
      // grep exits 1 when nothing matched. Both are normal, not failures.
      result.errors.push(`dmesg: ${error?.message || error}`);
      if (verbose) console.log(`[VERBOSE] kill-diagnostics: dmesg probe unavailable: ${error?.message || error}`);
    }
  }

  if (verbose) {
    console.log(`[VERBOSE] kill-diagnostics: cgroup oom=${result.cgroup.oom} oom_kill=${result.cgroup.oomKill}, mem available=${formatBytes(result.memory.availableBytes)}/${formatBytes(result.memory.totalBytes)}, victims=${result.victims.length}`);
  }
  return result;
}

function memoryRatio(memory) {
  const available = finite(memory?.availableBytes);
  const total = finite(memory?.totalBytes);
  if (available === null || total === null || total <= 0) return null;
  return available / total;
}

function describeMemory(memory, timestamp) {
  const available = finite(memory?.availableBytes);
  const total = finite(memory?.totalBytes);
  if (available === null || total === null) return null;
  const usedPercent = total > 0 ? (100 * (total - available)) / total : null;
  const at = timestamp ? ` at ${timestamp}` : '';
  return `${formatBytes(available)} of ${formatBytes(total)} RAM available${usedPercent === null ? '' : ` (${usedPercent.toFixed(1)}% used)`}${at}`;
}

function describeDisk(disk, timestamp) {
  const usedPercent = finite(disk?.usedPercent);
  const available = finite(disk?.availableBytes);
  if (usedPercent === null && available === null) return null;
  const at = timestamp ? ` at ${timestamp}` : '';
  const parts = [];
  if (available !== null) parts.push(`${formatBytes(available)} free`);
  if (finite(disk?.totalBytes) !== null) parts.push(`of ${formatBytes(disk.totalBytes)}`);
  if (usedPercent !== null) parts.push(`(${usedPercent.toFixed(1)}% used)`);
  return `disk ${disk?.path || '/'}: ${parts.join(' ')}${at}`;
}

// Keep only a normalized refusal. A nested result can quote arbitrary
// historical failures, command arguments and private paths.
const STORAGE_REFUSAL = /(?:^|[:(]\s*|\berror\s+)(ENOSPC|no space left on device|EDQUOT|disk quota exceeded)\b/i;
export function findDiskFullMarker(logText) {
  if (typeof logText !== 'string' || !logText) return null;
  const lines = logText.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const raw = lines[index];
    if (!/ENOSPC|EDQUOT|no space left|disk quota/i.test(raw) || isQuotedMemoryReason(raw)) continue;
    const line = stripSessionLogPrefix(raw).replace(/^\[STDERR\]\s*/i, '');
    const refusal = line.match(STORAGE_REFUSAL)?.[1];
    if (!refusal) continue;
    return /quota|EDQUOT/i.test(refusal) ? { code: 'EDQUOT', line: 'EDQUOT: disk quota exceeded' } : { code: 'ENOSPC', line: 'ENOSPC: no space left on device' };
  }
  return null;
}

function isDiskFull(disk) {
  const usedPercent = finite(disk?.usedPercent);
  const available = finite(disk?.availableBytes);
  return (usedPercent !== null && usedPercent >= DISK_FULL_USED_PERCENT) || (available !== null && available <= DISK_FULL_AVAILABLE_BYTES);
}

/**
 * Decide WHY a session was killed, from the evidence available.
 *
 * The order encodes confidence: a kernel OOM report or a container OOM flag is
 * proof; a resource marker showing exhausted memory/disk is strong
 * circumstantial evidence; a signal exit with healthy resources is a forced
 * kill (an operator, a supervisor, or `docker stop`).
 *
 * @param {Object} [params]
 * @param {string} [params.logText] - Session log text (parsed for markers)
 * @param {Object} [params.resourceMarkers] - Pre-parsed parseResourceMarkers() output
 * @param {boolean} [params.oomKilled] - Docker `State.OOMKilled`
 * @param {number|null} [params.exitCode]
 * @param {Object|null} [params.system] - collectSystemKillDiagnostics() result
 * @param {boolean} [params.stopRequestedByUser] - The operator asked for the stop
 * @param {boolean|null} [params.reportedMemoryExhausted] - `$ --status` `memoryExhausted` (start-command >= 0.33.0)
 * @param {string|null} [params.reportedMemoryExhaustedReason] - `$ --status` `memoryExhaustedReason` (the evidence line)
 * @param {string|null} [params.reportedExitReason] - `$ --status` `exitReason` hint, e.g. `memory-exhaustion (v8-heap-limit)`
 * @param {Object|null} [params.reportedCgroupMemory] - Task cgroup counters saved by start-command >= 0.35.2
 * @param {Object|null} [params.observedDisk] - Lowest host disk reading the monitor took while the session ran (issue #2303)
 * @param {string|null} [params.unobservedExit] - Why the reported success was not trusted (issue #2303)
 * @param {string|null} [params.statusQueryFailure] - Why the session was judged without a status record (issue #2303)
 * @returns {{cause: string, summary: string, evidence: string[], memory: Object|null, disk: Object|null, victims: Array}}
 */
export function describeKillCause({ logText = null, resourceMarkers = null, oomKilled = false, mainOom = false, exitCode = null, system = null, stopRequestedByUser = false, reportedMemoryExhausted = null, reportedMemoryExhaustedReason = null, reportedExitReason = null, reportedCgroupMemory = null, observedDisk = null, unobservedExit = null, statusQueryFailure = null } = {}) {
  const { interrupt, child, firstOom, autoCommit, logUpload } = readExitMarkers(logText);
  const wrapped = child?.code === 137 && exitCode === 1;
  if (wrapped && !resourceMarkers) {
    const beforeCleanup = String(logText).split(/\n[^\n]*"phase"\s*:\s*"(?:uploading-log|solve_exit)"/)[0];
    resourceMarkers = parseResourceMarkers(beforeCleanup);
  }
  const parsed = resourceMarkers || (logText ? parseResourceMarkers(logText) : { markers: [], byPhase: {} });
  const memoryMarker = selectLastMemoryResourceMarker(parsed);
  const heapMarker = selectLastHeapResourceMarker(parsed);
  const diskMarker = selectLastDiskResourceMarker(parsed);
  const memory = memoryMarker?.memory || null;
  const disk = diskMarker?.disk || null;
  // These probes run in the bot, whose cgroup and dmesg may include other
  // tasks or older incidents. Only an explicitly attributed source can decide
  // this task's cause; otherwise retain the probes as labelled context.
  const systemVictims = Array.isArray(system?.victims) ? system.victims : [];
  const victims = system?.sessionScoped === true ? systemVictims : [];
  const monitorOomKills = finite(system?.cgroup?.oomKill);
  const cgroupOomKills = system?.sessionScoped === true ? monitorOomKills : null;

  const evidence = [];
  const memoryLine = describeMemory(memory, memoryMarker?.timestamp || null);
  if (firstOom) evidence.push(`Cgroup OOM kill first observed by start-command at ${firstOom}`);
  if (memoryLine) evidence.push(`last session memory reading — ${memoryLine} (phase \`${memoryMarker.phase}\`)`);
  // Issue #2189: report the heap against its own limit, which is the number that
  // decides a "JavaScript heap out of memory" abort — host RAM does not.
  const heapMemory = heapMarker?.memory || null;
  const heapUsedPercent = finite(heapMemory?.processHeapUsedPercent);
  const heapLine = heapMemory ? `${formatHeapUsage(heapMemory)}${heapMarker?.timestamp ? ` at ${heapMarker.timestamp}` : ''}` : null;
  if (heapLine) evidence.push(`last session V8 heap reading — ${heapLine} (phase \`${heapMarker.phase}\`)`);
  const diskLine = describeDisk(disk, diskMarker?.timestamp || null);
  if (diskLine) evidence.push(`last session ${diskLine} (phase \`${diskMarker.phase}\`)`);
  // Issue #2303: the in-band markers are written at phase boundaries and can be
  // an hour stale when the disk fills; the monitor's own lowest reading is not.
  const observedDiskLine = describeDisk(observedDisk, observedDisk?.observedAt || null);
  if (observedDiskLine) evidence.push(`lowest host ${observedDiskLine} observed by the monitor while the session ran`);
  if (unobservedExit) evidence.push(`the reported success was not trusted — ${unobservedExit}`);
  if (statusQueryFailure) evidence.push(statusQueryFailure);
  // Issue #2498: how close the container came to its own limit, and how many
  // processes the OOM killer took there — one OOM event can take several.
  const cgroupMarker = selectLastCgroupResourceMarker(parsed);
  const cgroupLine = describeCgroupMemory(cgroupMarker?.cgroupMemory);
  if (cgroupLine && !(hasKills(reportedCgroupMemory) && !cgroupMarker.cgroupMemory.oomKills)) evidence.push(`last session container cgroup reading — ${cgroupLine}${cgroupMarker.timestamp ? ` at ${cgroupMarker.timestamp}` : ''} (phase \`${cgroupMarker.phase}\`)`);
  const reportedCgroupLine = describeCgroupMemory(reportedCgroupMemory);
  if (reportedCgroupLine) evidence.push(`start-command watcher container cgroup reading — ${reportedCgroupLine}`);
  // Either source can miss the final increment when the cgroup disappears.
  // A zero in one sample must not erase a positive task observation in another.
  const taskCgroupOomObserved = hasKills(reportedCgroupMemory) || hasKills(cgroupMarker?.cgroupMemory);
  if (oomKilled) evidence.push('container reports `State.OOMKilled = true` (an OOM event hit the container cgroup)');
  if (monitorOomKills !== null && monitorOomKills > 0) evidence.push(`${system?.sessionScoped === true ? 'session' : 'monitor'} cgroup \`memory.events\` reports ${monitorOomKills} OOM kill(s)${system?.sessionScoped === true ? '' : ' (not attributed to this task)'}`);
  const systemMemoryLine = describeMemory(system?.memory, null);
  if (systemMemoryLine) evidence.push(`host memory now — ${systemMemoryLine}`);
  if (system?.pressure) evidence.push(`\`/proc/pressure/memory\`: ${system.pressure}`);
  for (const victim of systemVictims.slice(-3)) {
    evidence.push(`kernel OOM killer terminated \`${victim.comm || 'unknown'}\` (pid ${victim.pid ?? '?'})${system?.sessionScoped === true ? '' : ' (not attributed to this task)'}`);
  }

  // Issue #2189: the ground truth for a runtime that exhausted its OWN heap is
  // the fatal line it printed, not the cgroup counters — those legitimately read
  // zero for a V8 self-abort. Only an abnormal ending is allowed to be upgraded,
  // so a log that merely mentions the phrase cannot manufacture a diagnosis.
  const abnormalExit = exitCode === null || exitCode !== 0;
  // Issue #4091: what the session was doing (its last `[HIVE-MIND SOLVE]` marker),
  // and whether its interrupt handler ran. Docker stop sends SIGTERM first.
  const lastPhase = wrapped ? `${child.tool} execution (before solve cleanup)` : describeSolveProgressForDiagnostics(parseSolveProgressEvent(logText));
  if (lastPhase) evidence.push(`last \`/solve\` phase marker: ${lastPhase}`);
  mainOom = mainOom && exitCode === 137;
  if (mainOom) evidence.push('The launcher recorded a cgroup OOM kill of the main process.');
  const cgroupEvidence = mainOom || oomKilled || taskCgroupOomObserved || cgroupOomKills > 0 || victims.length > 0;
  const stoppedByOperator = Boolean(stopRequestedByUser || (interrupt && !cgroupEvidence && [null, 130, 137, 143].includes(exitCode)));
  if (wrapped) evidence.unshift(`${child.tool} exited 137 (SIGKILL${cgroupEvidence ? ', cgroup OOM evidence' : ''}). The solve wrapper exited 1.`);
  if (stoppedByOperator && interrupt) evidence.unshift('The solve interrupt handler ran.');
  if (exitCode === 137 || wrapped) {
    if (!autoCommit || autoCommit === 'start') evidence.unshift('⚠️ SIGKILL interrupted shutdown. Auto-commit and push are unconfirmed. Edits may exist only in the stopped container. Preserve it until you verify the PR branch.');
    if (logUpload === 'start' || (!logUpload && lastPhase?.includes('uploading-log'))) evidence.unshift('SIGKILL may have cut off the log upload.');
  }
  const fatalMemoryMarker = abnormalExit && (!cgroupEvidence || exitCode === 134) && !stoppedByOperator ? findFatalMemoryMarker(logText) : null;
  const diskFullMarker = abnormalExit ? findDiskFullMarker(logText) : null;
  if (diskFullMarker) evidence.push(`the log reports a storage refusal: \`${diskFullMarker.line}\``);
  if (fatalMemoryMarker) {
    evidence.push(`the ${fatalMemoryMarker.runtime} runtime aborted on its own heap limit: \`${fatalMemoryMarker.line}\` (a self-abort is invisible to \`docker inspect\` and to cgroup OOM counters)`);
  }

  // Issue #2189 also went upstream: start-command 0.33.0 (link-foundation/start
  // #164, #165) performs the same tail scan inside `$` and reports it as
  // `memoryExhausted` / `memoryExhaustedReason` / `exitReason`. Consuming it
  // catches the case our own scan cannot: the fatal line scrolled out of the
  // bounded window we read, but `$` saw it when the command exited. The local
  // scan stays as defense in depth — these fields are absent on an older `$`.
  const reportedExitReasonText = typeof reportedExitReason === 'string' && reportedExitReason.trim() ? reportedExitReason.trim() : null;
  let reportedMemoryExhaustion = abnormalExit && !stoppedByOperator && !cgroupEvidence && !isQuotedMemoryReason(reportedMemoryExhaustedReason) && (reportedMemoryExhausted === true || (reportedExitReasonText !== null && reportedExitReasonText.startsWith(UPSTREAM_MEMORY_EXHAUSTION_PREFIX)));
  // `memory-exhaustion (v8-heap-limit)` → `v8-heap-limit`: the prefix is already
  // said in words by the surrounding sentence, so only the mechanism is new.
  const reportedMechanism =
    reportedMemoryExhaustion && reportedExitReasonText
      ? reportedExitReasonText
          .slice(UPSTREAM_MEMORY_EXHAUSTION_PREFIX.length)
          .trim()
          .replace(/^\((.*)\)$/, '$1') || null
      : null;
  // Issue #2498: a report derived only from the sticky container flag says no
  // more than `oomKilled` — and for an ordinary exit nothing about the main process.
  const reportedFromContainerFlag = reportedMemoryExhaustion && (reportedMemoryExhaustedReason === UPSTREAM_CONTAINER_FLAG_REASON || (reportedMechanism === UPSTREAM_CONTAINER_FLAG_MECHANISM && !reportedMemoryExhaustedReason));
  if (reportedFromContainerFlag) {
    if (!oomKilled) evidence.push('container reports `State.OOMKilled = true` via `$ --status` (an OOM event hit the container cgroup)');
    oomKilled = true;
    reportedMemoryExhaustion = false;
  } else if (reportedMemoryExhaustion) {
    const detail = reportedMemoryExhaustedReason ? `: \`${reportedMemoryExhaustedReason}\`` : '';
    evidence.push(`\`$ --status\` reports memory exhaustion${reportedMechanism ? ` (\`${reportedMechanism}\`)` : ''}${detail}`);
  } else if (reportedExitReasonText && abnormalExit && !reportedExitReasonText.startsWith(UPSTREAM_MEMORY_EXHAUSTION_PREFIX)) {
    // Issue #4091: start-command cannot see who sent the signal; for a `/stop` it was the stop itself.
    const sentByStop = stoppedByOperator && /cause unknown/i.test(reportedExitReasonText) ? ' — the signal came from the requested stop (start-command sends SIGKILL when its stop grace period runs out), so "cause unknown" only means start-command did not record the sender' : '';
    evidence.push(`\`$ --status\` reports \`exitReason = ${reportedExitReasonText}\`${sentByStop}`);
  }

  const ratio = memoryRatio(memory);
  const memoryExhausted = ratio !== null && ratio <= MEMORY_EXHAUSTED_AVAILABLE_RATIO;
  // A heap already at the limit is only evidence of a kill when the session
  // actually ended abnormally — a healthy run may legitimately end near its cap.
  const heapExhausted = abnormalExit && heapUsedPercent !== null && heapUsedPercent >= HEAP_EXHAUSTED_PERCENT;
  const markerDiskFull = isDiskFull(disk);
  const observedDiskFull = isDiskFull(observedDisk);
  const diskFull = markerDiskFull || observedDiskFull || Boolean(diskFullMarker);
  const containerOomObserved = mainOom || oomKilled || taskCgroupOomObserved;
  // The sticky observation is still reported for an ordinary exit as an
  // earlier event. It cannot explain another signal: the OOM killer sends
  // SIGKILL, not SIGTERM/SIGABRT/SIGSEGV (start-command #180, issue #2498).
  const containerOomExplainsExit = containerOomObserved && (exitCode === null || exitCode < 128 || exitCode === 137);
  const containerOomAtExit = containerOomObserved && exitCode !== 134;

  let cause = KILL_CAUSE_UNKNOWN;
  if (stoppedByOperator) {
    cause = KILL_CAUSE_FORCED_KILL;
  } else if (victims.length > 0 || (cgroupOomKills !== null && cgroupOomKills > 0) || containerOomExplainsExit || memoryExhausted || fatalMemoryMarker || heapExhausted || reportedMemoryExhaustion) {
    cause = KILL_CAUSE_OUT_OF_MEMORY;
  } else if (diskFullMarker?.code === 'EDQUOT') {
    cause = KILL_CAUSE_DISK_QUOTA;
  } else if (diskFull) {
    cause = KILL_CAUSE_DISK_FULL;
  } else if (describeExitSignal(exitCode)) {
    cause = KILL_CAUSE_FORCED_KILL;
  }

  let summary;
  if (cause === KILL_CAUSE_OUT_OF_MEMORY && mainOom) {
    summary = 'out of memory — the cgroup OOM killer terminated the main process (exit 137)';
  } else if (cause === KILL_CAUSE_OUT_OF_MEMORY && fatalMemoryMarker && victims.length === 0 && !containerOomAtExit && !(cgroupOomKills > 0)) {
    // Issue #2189: appending "10.3 GB of 11.7 GB RAM available" to "out of
    // memory" reads as a contradiction. For a runtime self-abort the host being
    // healthy is the whole point, so say which limit was actually hit.
    summary = `out of memory — the ${fatalMemoryMarker.runtime} runtime hit its own heap limit, not the machine's: \`${fatalMemoryMarker.line}\`${memoryLine ? ` (host memory was fine: ${memoryLine})` : ''}`;
  } else if (cause === KILL_CAUSE_OUT_OF_MEMORY && heapExhausted && victims.length === 0 && !containerOomAtExit && !(cgroupOomKills > 0) && !memoryExhausted) {
    // Same shape as the fatal-marker case, but reconstructed from telemetry when
    // the fatal line itself was lost (truncated tail, killed before flushing).
    summary = `out of memory — the runtime's own heap was exhausted: ${heapLine}${memoryLine ? ` (host memory was fine: ${memoryLine})` : ''}`;
  } else if (cause === KILL_CAUSE_OUT_OF_MEMORY && reportedMemoryExhaustion && victims.length === 0 && !containerOomAtExit && !(cgroupOomKills > 0) && !memoryExhausted) {
    // Only `$` saw the evidence (our bounded window missed the fatal line).
    // Quote what it saw rather than falling back to the host-memory phrasing,
    // which would again read as a contradiction on a healthy machine.
    summary = `out of memory — start-command reported memory exhaustion${reportedMechanism ? ` (${reportedMechanism})` : ''}${reportedMemoryExhaustedReason ? `: \`${reportedMemoryExhaustedReason}\`` : ''}${memoryLine ? ` (host memory was fine: ${memoryLine})` : ''}`;
  } else if (cause === KILL_CAUSE_OUT_OF_MEMORY && containerOomObserved && !memoryExhausted && victims.length === 0 && memoryLine) {
    summary = `container OOM event — a process in the task cgroup was killed earlier; the last sampled memory reading was ${memoryLine}`;
  } else if (cause === KILL_CAUSE_OUT_OF_MEMORY) {
    const victim = victims.length > 0 ? `, kernel OOM killer terminated \`${victims[victims.length - 1].comm || 'unknown'}\` (pid ${victims[victims.length - 1].pid ?? '?'})` : '';
    summary = `out of memory${memoryLine ? ` — ${memoryLine}` : ''}${victim}`;
  } else if (cause === KILL_CAUSE_DISK_QUOTA) {
    summary = diskFullMarker.line;
  } else if (cause === KILL_CAUSE_DISK_FULL) {
    const fullDiskLine = markerDiskFull ? diskLine : observedDiskFull ? `host ${observedDiskLine}` : diskFullMarker ? `\`${diskFullMarker.line}\`` : diskLine;
    summary = `disk full${fullDiskLine ? ` — ${fullDiskLine}` : ''}`;
  } else if (cause === KILL_CAUSE_FORCED_KILL) {
    const healthy = [memoryLine ? `memory (${memoryLine})` : null, diskLine ? diskLine : null].filter(Boolean).join(', ');
    summary = stoppedByOperator ? `stopped by operator (/stop) — ${exitCode === 137 ? 'SIGKILL during shutdown (Docker stop sends SIGTERM and escalates after its grace period)' : 'interrupt requested'}${lastPhase ? ` during ${lastPhase}` : ''}` : `forced kill${healthy ? ` — ${healthy} were within normal limits` : ' — no resource exhaustion was observed'}`;
  } else if (unobservedExit) {
    summary = 'unknown — the container was removed while still running, and no memory or disk exhaustion was observed';
  } else if (statusQueryFailure) {
    summary = 'unknown — the session status could not be read and its backend is gone, and no memory or disk exhaustion was observed';
  } else {
    summary = 'unknown — no resource marker, cgroup counter or kernel OOM report was available';
  }

  if (stoppedByOperator && containerOomObserved) evidence.unshift('Earlier container OOM flags and cumulative counters do not explain this stop.');
  if (memoryMarker?.timestamp) evidence.push('Phase samples are historical, not exit-time measurements.');
  return { cause, summary, evidence, child, stoppedByOperator, lastPhase, memory, heap: heapMemory, heapUsedPercent, disk, observedDisk, diskFullMarker, victims, fatalMemoryMarker, reportedMemoryExhaustion, reportedExitReason: reportedExitReasonText };
}

/**
 * Telegram/PR section describing why the session was killed.
 *
 * @param {Object} diagnosis - describeKillCause() result
 * @param {Object} [options]
 * @param {string|null} [options.locale]
 * @param {boolean} [options.notTheCause] - Issue #2498: solve stopped on its own, so the event is reported, not blamed
 * @returns {string} Markdown block, or '' when there is nothing to report
 */
export function formatKillDiagnosticsSection(diagnosis, { locale = null, survived = false, notTheCause = false } = {}) {
  if (!diagnosis || diagnosis.cause === KILL_CAUSE_UNKNOWN) {
    if (!diagnosis?.evidence?.length) return '';
  }
  const title = survived ? 'Container OOM event diagnostics' : notTheCause ? text(locale, 'telegram.session_kill_event_diagnostics', 'Container OOM event diagnostics (not the cause of this stop)') : text(locale, 'telegram.session_kill_diagnostics', 'Kill diagnostics');
  const causeLabel = notTheCause ? text(locale, 'telegram.session_kill_event', 'Event') : text(locale, 'telegram.session_kill_cause', 'Cause');
  const lines = [`🔎 *${title}*`, `${causeLabel}: ${diagnosis.summary}`];
  for (const item of diagnosis.evidence) lines.push(`• ${item}`);
  return lines.join('\n');
}

export const SURVIVED_TITLE = 'ℹ️ Work session completed — an earlier container OOM event did not stop it';
export const SURVIVED_DETAIL = 'The work session survived the container OOM event and completed. No recovery was needed and no replacement session was launched.';

/**
 * The warning the issue asks for: a session that hit an out-of-memory event (or
 * any other kill) and nevertheless completed must say so, instead of reading as
 * an ordinary success.
 *
 * @param {Object} [options]
 * @param {string} [options.cause] - Kill cause constant
 * @param {string|null} [options.observedAt] - When the event was observed
 * @param {string|null} [options.locale]
 * @param {boolean} [options.resumed] - A new working session was started
 * @returns {string} Markdown block, or '' when nothing was recovered from
 */
export function formatKillRecoverySection({ cause = KILL_CAUSE_OUT_OF_MEMORY, observedAt = null, locale = null, resumed = false } = {}) {
  if (!resumed && cause === KILL_CAUSE_OUT_OF_MEMORY) return [SURVIVED_TITLE, SURVIVED_DETAIL, observedAt && `OOM event first observed by the bot at ${observedAt}.`].filter(Boolean).join('\n');
  const key = cause === KILL_CAUSE_OUT_OF_MEMORY ? 'telegram.session_recovered_oom' : 'telegram.session_recovered_kill';
  const fallback = cause === KILL_CAUSE_OUT_OF_MEMORY ? 'recovered from out of memory' : 'recovered from forced kill';
  const lines = [`⚠️ *${text(locale, key, fallback)}*`];
  if (observedAt) {
    lines.push(text(locale, 'telegram.session_recovered_at', `The event was observed at ${observedAt}; the work session kept running and completed.`, { observedAt }));
  }
  if (resumed) {
    lines.push(text(locale, 'telegram.session_recovered_resumed', 'A new working session was started to recover from the kill.'));
  }
  return lines.join('\n');
}

/**
 * The counterpart for a session that did NOT survive: `--on-session-kill=resume`
 * started a fresh working session, and the Telegram report must say so with the
 * same words the pull-request notice uses — that is the "consistent in ALL
 * places" requirement of issue #2134.
 *
 * @param {Object} [options]
 * @param {string|null} [options.sessionId] - Id of the recovery working session
 * @param {number|null} [options.attempt]
 * @param {number|null} [options.maxAttempts]
 * @param {string|null} [options.locale]
 * @returns {string} Markdown block, or '' when no recovery session was started
 */
export function formatKillResumeSection({ sessionId = null, attempt = null, maxAttempts = null, locale = null } = {}) {
  if (!sessionId) return '';
  const withAttempt = Number.isFinite(attempt) && Number.isFinite(maxAttempts);
  const attemptText = withAttempt ? `${attempt}/${maxAttempts}` : '';
  const key = withAttempt ? 'telegram.session_kill_resumed_attempt' : 'telegram.session_kill_resumed';
  const fallback = withAttempt ? `🔄 A new working session was started to recover from this kill (attempt ${attemptText}): ${sessionId}` : `🔄 A new working session was started to recover from this kill: ${sessionId}`;
  return text(locale, key, fallback, { attempt: attemptText, sessionId });
}

/**
 * Read a session log, diagnose the kill and render the Telegram section in one
 * call. Never throws — returns '' when nothing can be said.
 *
 * @param {string|null} logPath
 * @param {Object} [options]
 * @returns {Promise<{section: string, diagnosis: Object|null}>}
 */
export async function buildKillDiagnosticsSection(logPath, { verbose = false, readFile = fsPromises.readFile, maxLogBytes = KILL_DIAGNOSTICS_LOG_BYTES, minByteOffset = 0, oomKilled = false, mainOom = false, exitCode = null, stopRequestedByUser = false, locale = null, collectSystem = collectSystemKillDiagnostics, reportedMemoryExhausted = null, reportedMemoryExhaustedReason = null, reportedExitReason = null, reportedCgroupMemory = null, observedDisk = null, unobservedExit = null, statusQueryFailure = null } = {}) {
  try {
    let logText = '';
    if (logPath) {
      // Issue #2189: this used to be `readFile(logPath, 'utf8')`. The bot ran it
      // once per monitor tick for a session it never marked handled, so a 134 MB
      // transcript was pulled into the bot's own heap over and over. Everything
      // this function needs — the `📈 [RESOURCES]` markers and the runtime's
      // dying `FATAL ERROR` line — lives at the two ends of the transcript.
      logText = await readLogTextBounded(logPath, { readFile, maxBytes: maxLogBytes, minByteOffset, verbose });
    }
    const system = await collectSystem({ verbose });
    const diagnosis = describeKillCause({ logText, oomKilled, mainOom, exitCode, system, stopRequestedByUser, reportedMemoryExhausted, reportedMemoryExhaustedReason, reportedExitReason, reportedCgroupMemory, observedDisk, unobservedExit, statusQueryFailure });
    if (verbose) console.log(`[VERBOSE] kill-diagnostics: cause=${diagnosis.cause} — ${diagnosis.summary}`);
    return { section: formatKillDiagnosticsSection(diagnosis, { locale }), diagnosis };
  } catch (error) {
    if (verbose) console.log(`[VERBOSE] kill-diagnostics: diagnosis failed: ${error?.message || error}`);
    return { section: '', diagnosis: null };
  }
}
