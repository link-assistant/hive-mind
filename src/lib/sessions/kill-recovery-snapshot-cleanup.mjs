/**
 * Smaller and fewer container snapshots for in-place kill recoveries (#2889).
 *
 * The incident behind #2889 committed four stopped containers of 11-37 GiB
 * each, mostly Cargo `target/`, and left every original container and every
 * `start-command-resume/*` image on disk afterwards. This module holds the
 * Docker-side pieces Hive Mind can do on its own:
 *
 * - **Launch inspection.** Containers started by start-command >= 0.37.0 carry
 *   a command handoff, so `$ --resume` runs the recovery with `docker start`
 *   and commits nothing. Those need neither the snapshot queue nor a prune.
 * - **Cache pruning.** A container started with Hive Mind's fail-closed start
 *   gate can be started again safely: without the gate file its first process
 *   only waits. While it waits, regenerable build caches are deleted with
 *   `docker exec`, then the container is killed and committed without them.
 *   Only directories marked by the Cache Directory Tagging specification
 *   (Cargo writes `CACHEDIR.TAG` into `target/`) and `node_modules/.cache` are
 *   removed; directories holding sources (`.git`, `Cargo.toml`, `package.json`)
 *   never are. Containers whose gate times out, or that have a handoff, would
 *   run their original command when started, so they are never started here.
 * - **Cleanup.** Once the snapshot-derived container is running, the stopped
 *   original is redundant: its files are in the snapshot image. When the task
 *   finally finishes and its container is removed, the snapshot images of its
 *   resume chain are removed too. Neither removal is forced, so Docker refuses
 *   it while anything still uses the container or image.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2889
 * @see https://bford.info/cachedir/
 */

import { beginPrune, legacyGate } from '../docker/isolation/prune-proof.mjs';
import { removeStoppedContainer, removeOwnedSnapshot, verifySnapshotCleanup, snapshotImageName } from '../docker/isolation/snapshot-proof.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { shellQuote } from '../runtime/shell-command.mjs';

const execFileAsync = promisify(execFile);

/** First line of a valid `CACHEDIR.TAG` (Cache Directory Tagging specification). */
export const CACHEDIR_TAG_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';
/** Where task workspaces live inside Hive Mind containers. */
export const SNAPSHOT_PRUNE_ROOTS = Object.freeze(['/tmp', '/home', '/root', '/workspace']);
/** Upper bound for one prune; the container is killed afterwards either way. */
export const SNAPSHOT_PRUNE_TIMEOUT_MS = 10 * 60 * 1000;
/** Exit status of the prune script when the start gate is no longer closed. */
const GATE_OPEN_EXIT = 3;
const GATE_MARKER = 'hive-mind-disk-baseline-';
const HANDOFF_ARGV0 = 'start-command-handoff';
const SNAPSHOT_IMAGE_PATTERN = /^start-command-resume\/[a-z0-9._-]+:\d+$/;

/**
 * What a task container runs when it is started, from its `Entrypoint` + `Cmd`.
 * @param {string[]|null} argv
 * @returns {{commandHandoff: boolean, startGate: 'fail-closed'|'timed'|null}|null}
 */
export function describeDockerTaskLaunch(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return null;
  const commandHandoff = ['sh', '/bin/sh'].includes(argv[0]) && argv[1] === '-c' && argv[3] === HANDOFF_ARGV0 && typeof argv[2] === 'string' && argv[2].includes('exec sh "$p"') && argv[2].includes('exec "$@"');
  const command = commandHandoff ? argv.slice(5) : argv;
  const timed = typeof command[2] === 'string' && command[2].startsWith('gate=') && command[2].includes(GATE_MARKER) && command[2].includes('"$i" -lt');
  return { commandHandoff, startGate: legacyGate(command) ? 'fail-closed' : timed ? 'timed' : null };
}

/** `docker inspect` the container's launch command; null when unavailable. */
export async function inspectDockerTaskLaunch(containerName, { run = execFileAsync, verbose = false } = {}) {
  try {
    const { stdout } = await run('docker', ['container', 'inspect', '--format', '{{json .Config}}', '--', containerName], { timeout: 5000, maxBuffer: 65536 });
    const config = JSON.parse(stdout);
    const launch = describeDockerTaskLaunch([...(config?.Entrypoint || []), ...(config?.Cmd || [])]);
    if (verbose) console.log(`[VERBOSE] Launch of ${containerName}: ${JSON.stringify(launch)}`);
    return launch;
  } catch (error) {
    if (verbose) console.log(`[VERBOSE] Could not inspect the launch command of ${containerName}: ${error?.message || error}`);
    return null;
  }
}

/** Only a fail-closed gate without a handoff keeps a started container idle. */
export function canPruneStoppedContainer(launch) {
  return Boolean(launch && !launch.commandHandoff && launch.startGate === 'fail-closed');
}

/**
 * The `sh` script run inside the gated container. Prints `pruned <KiB> <dir>`
 * per removed directory. With `requireGate`, it first checks that PID 1 is
 * still the gate loop, so it can never run beside the task itself.
 */
export function buildSnapshotCachePruneScript({ roots = SNAPSHOT_PRUNE_ROOTS, requireGate = true } = {}) {
  const quoted = roots.map(shellQuote).join(' ');
  const protectedDirs = ['/', ...roots].map(shellQuote).join('|');
  // Never parse find output as lines. A cache name may contain a newline
  // and its prefix can be an unrelated directory with work in progress.
  const prune = [
    `sig=${shellQuote(CACHEDIR_TAG_SIGNATURE)}`,
    'for hit do',
    '  case "$hit" in *\'\n\'*) continue ;; esac',
    '  case "$hit" in */CACHEDIR.TAG) dir=${hit%/CACHEDIR.TAG}; [ "$(head -c 43 "$hit" 2>/dev/null)" = "$sig" ] || continue ;; */node_modules/.cache) dir=$hit ;; *) continue ;; esac',
    `  case "$dir" in ''|${protectedDirs}) continue ;; esac`,
    '  [ "${dir%/*}" = /home ] && continue',
    '  [ -d "$dir" ] && [ ! -L "$dir" ] || continue',
    '  [ -e "$dir/Cargo.toml" ] || [ -e "$dir/package.json" ] && continue',
    // Include worktree pointer files and repositories nested below a cache.
    '  nested=$(find "$dir" -name .git -print -quit) || continue',
    '  [ -z "$nested" ] || continue',
    '  case "$dir" in /*) parent=$dir ;; *) continue ;; esac',
    '  while [ -n "$parent" ] && [ ! -e "$parent/.git" ] && [ ! -L "$parent/.git" ]; do parent=${parent%/*}; done',
    '  if [ -n "$parent" ]; then',
    '    files=$(git -c core.fsmonitor=false -C "$dir" ls-files --cached --others --directory --exclude-standard -- .) || continue',
    '    [ -z "$files" ] || continue',
    '  fi',
    '  kib=$(du -sk "$dir") || continue',
    '  kib=${kib%%[!0-9]*}',
    '  [ -n "$kib" ] || continue',
    '  rm -rf -- "$dir" && printf "pruned %s %s\\n" "$kib" "$dir"',
    'done',
  ].join('\n');
  return [
    // The marker is assembled at run time, so this script's own command line
    // (PID 1 when it is not run through `docker exec`) never matches it.
    requireGate ? `marker="hive-mind-disk"-"baseline-"; case "$(tr '\\000' ' ' < /proc/1/cmdline 2>/dev/null)" in *"$marker"*) ;; *) echo gate-open; exit ${GATE_OPEN_EXIT} ;; esac` : null,
    `for root in ${quoted}; do`,
    '  [ -d "$root" ] || continue',
    `  find "$root" -xdev -name .git -prune -o \\( -type f -name CACHEDIR.TAG -o -type d -path '*/node_modules/.cache' -prune \\) -exec sh -c ${shellQuote(prune)} prune {} + || exit 1`,
    'done',
    'exit 0',
  ]
    .filter(Boolean)
    .join('\n');
}

/** @returns {{paths: string[], freedBytes: number, gateOpen: boolean}} */
export function parseSnapshotCachePruneOutput(output) {
  const paths = [];
  let freedBytes = 0;
  let gateOpen = false;
  for (const line of String(output || '').split('\n')) {
    if (line.trim() === 'gate-open') gateOpen = true;
    const match = /^pruned (\d+) (.+)$/.exec(line);
    if (!match) continue;
    paths.push(match[2]);
    freedBytes += Number(match[1]) * 1024;
  }
  return { paths, freedBytes, gateOpen };
}

/**
 * Start a stopped, fail-closed gated container, prune its regenerable caches
 * while the gate holds it idle, and kill it again. Never throws.
 * @returns {Promise<{pruned: boolean, freedBytes: number, paths: string[], reason: string|null}>}
 */
export async function pruneStoppedContainerCaches(containerName, { launch = null, originalId, executionUuid, cancelled = () => false, run = execFileAsync, roots = SNAPSHOT_PRUNE_ROOTS, timeoutMs = SNAPSHOT_PRUNE_TIMEOUT_MS, verbose = false } = {}) {
  const skip = reason => ({ pruned: false, freedBytes: 0, paths: [], reason });
  if (!canPruneStoppedContainer(launch)) {
    if (launch?.commandHandoff) return skip('the container has a start-command handoff and resumes without a snapshot');
    return skip(launch?.startGate === 'timed' ? 'starting the container would run its original task once the start gate times out' : 'the container was not started behind a fail-closed Hive Mind start gate');
  }
  const unknown = { ...skip('Docker did not confirm the end of cache cleanup'), uncertain: true };
  let active;
  try {
    active = await beginPrune(containerName, { originalId, executionUuid, run, cancelled });
  } catch (error) {
    return skip('Could not verify the stopped container: ' + (error?.code || error?.name));
  }
  if (!active) return skip('The stopped container, launch gate or execution could not be verified.');
  if (active.uncertain) return unknown;
  let parsed;
  let failure = null;
  try {
    if (cancelled()) throw new Error('Stop requested before pruning');
    const { stdout } = await run('docker', ['exec', active.id, 'sh', '-c', buildSnapshotCachePruneScript({ roots })], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    parsed = parseSnapshotCachePruneOutput(stdout);
  } catch (error) {
    parsed = parseSnapshotCachePruneOutput(error?.stdout);
    failure = error?.code || error?.name || 'Docker execution failed';
  }
  try {
    if (!(await active.stop())) return unknown;
  } catch {
    return unknown;
  }
  if (parsed.gateOpen) return skip('the start gate was already open, so the container was stopped without pruning');
  if (verbose) console.log(`[VERBOSE] Pruned ${parsed.paths.length} cache director${parsed.paths.length === 1 ? 'y' : 'ies'} (${parsed.freedBytes} bytes) from ${containerName}${failure ? ` before an error: ${failure}` : ''}`);
  return { pruned: parsed.paths.length > 0, freedBytes: parsed.freedBytes, paths: parsed.paths, reason: failure };
}

/**
 * Remove the stopped original once its snapshot-derived replacement runs.
 * Only a confirmed `docker-snapshot` pair qualifies; `docker rm` is not forced.
 * @returns {Promise<{removed: boolean, error: string|null}>}
 */
export async function removeReplacedResumeOriginal(result, { originalName, originalId, executionUuid, run = execFileAsync, verbose = false } = {}) {
  try {
    const proof = await verifySnapshotCleanup(result, { originalName, originalId, executionUuid, run });
    if (!proof) return { removed: false, error: `Kept ${originalName || '(unknown)'}: snapshot identity or preservation unverified.` };
    if (!(await removeStoppedContainer(proof.id, run))) return { removed: false, error: `Removal of ${originalName} unconfirmed.` };
    if (verbose) console.log(`[VERBOSE] Removed ${originalName}; its files continue in ${result.sessionName}`);
    return { removed: true, error: null };
  } catch (error) {
    return { removed: false, error: `Could not remove ${originalName}: ${error?.code || error?.name}` };
  }
}

/** Snapshot images behind a container, newest first, from its `-resume-N` chain. */
export function snapshotImagesForContainer(containerName) {
  const images = [];
  let current = String(containerName || '');
  for (let match = /^(.+)-resume-(\d+)$/.exec(current); match; match = /^(.+)-resume-(\d+)$/.exec(current)) {
    images.push(snapshotImageName(match[1], match[2]));
    current = match[1];
  }
  return images;
}

/**
 * Remove snapshot images without force; images still in use are retained.
 * @returns {Promise<{removed: string[], retained: Array<{image: string, error: string}>}>}
 */
export async function removeSnapshotImages(images, { executionUuid, run = execFileAsync, verbose = false } = {}) {
  const removed = [];
  const retained = [];
  for (const image of [...new Set(images || [])].filter(ref => SNAPSHOT_IMAGE_PATTERN.test(ref))) {
    try {
      if (await removeOwnedSnapshot(image, executionUuid, run)) removed.push(image);
      else retained.push({ image, error: 'Image ownership or removal unconfirmed.' });
    } catch (error) {
      retained.push({ image, error: error?.code || error?.name || 'Docker image cleanup failed' });
    }
  }
  if (verbose && (removed.length || retained.length)) console.log(`[VERBOSE] Snapshot images removed: ${removed.join(', ') || 'none'}; retained: ${retained.map(item => `${item.image} (${item.error})`).join(', ') || 'none'}`);
  return { removed, retained };
}
