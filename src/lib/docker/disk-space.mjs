/**
 * Free space on the Docker daemon's data root, for the `--isolation docker`
 * preflight and the kill-recovery snapshot guards. Split out of
 * lib/docker/isolation/index.mjs (issue #3469), which re-exports it.
 */
import { getDockerIsolationImage } from '../cli/hive/mind-image.mjs';
import { diagnoseFailure } from '../runtime/errors/diagnosis.mjs';
import { probeCommand } from '../runtime/probe-deadline.mjs';
import { selectedDisk, readHostSnapshot } from '../resources/resource-scope.mjs';
import { inContainer } from '../resources/resource-probes.mjs';
import { getCommandStreamDollar } from '../cli/start-command-cli.mjs';

// Same bound as the other docker queries of lib/docker/isolation/index.mjs (issue #3278).
const DOCKER_CLI_TIMEOUT_MS = 15_000;
let lastAlert;
function unknown(logger, reason) {
  // Timestamped diagnostics change on each sample even for one outage.
  const key = reason.replace(/ at [0-9T:.Z-]+\.$/, '');
  if (lastAlert?.key !== key || Date.now() - lastAlert.at > 600000) {
    logger.warn?.('Docker free space unknown. ' + reason);
    lastAlert = { key, at: Date.now() };
  }
  return null;
}

// A socket client cannot assume that its own /var/lib/docker is the daemon's.
// --mount fails for missing sources instead of creating them on the host.
async function daemonDisk($, root, image, storageDriver, logger, requireRoot) {
  if (!image || image.startsWith('-')) return unknown(logger, 'No local isolation image for the daemon probe. Check free space on the Docker host.');
  if (!storageDriver) {
    const driver = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) })`docker info --format ${'{{.Driver}}'}`;
    storageDriver = driver.stdout?.toString().trim() || '';
    if (driver.code !== 0 || !/^[a-z0-9_-]+$/i.test(storageDriver)) return unknown(logger, diagnoseFailure('Docker storage driver lookup', driver).message);
  }
  const roots = storageDriver === 'overlayfs' ? [root, '/var/lib/containerd'] : [root];
  const samples = [];
  let useDataLimit = false;
  for (const path of new Set(roots)) {
    if (!/^\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(path) || path.split('/').some(segment => segment === '..' || segment === '.')) return unknown(logger, 'Unsupported Docker data root path.');
    const mount = 'type=bind,src=' + path + ',dst=/disk,readonly,bind-recursive=disabled';
    const df = async flags => {
      const run = probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) });
      if (!useDataLimit) {
        const result = await run`docker run --rm --pull=never --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --pids-limit 16 --memory 32m --mount ${mount} --entrypoint df ${image} ${flags} /disk`;
        // A threaded box-dind parent cannot delegate a memory domain. Only
        // retry this read-only df, with a per-process data bound instead.
        if (result.code !== 125 || !/cannot enter cgroupv2 "[^"]*" with domain controllers -- it is in (?:threaded|domain threaded|an invalid state)/u.test(String(result.stderr ?? ''))) return result;
        useDataLimit = true;
      }
      // Docker applies --ulimit before runc installs seccomp. Set this
      // smaller limit after container setup and fail closed if sh refuses.
      const boundedDf = 'ulimit -d 32768 && exec df "$@"';
      return run`docker run --rm --pull=never --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --pids-limit 16 --mount ${mount} --entrypoint sh ${image} -c ${boundedDf} df ${flags} /disk`;
    };
    const response = await df('-Pk');
    const kb = parseDfAvailableKb(response.stdout);
    if (response.code !== 0 || kb === null) return unknown(logger, diagnoseFailure('Daemon df for ' + path, response).message);
    if (requireRoot) {
      const inodeResult = await df('-Pi');
      const free = parseDfAvailableKb(inodeResult.stdout);
      if (inodeResult.code !== 0 || free === null) return unknown(logger, diagnoseFailure('Daemon inode check for ' + path, inodeResult).message);
      if (free === 0) return { dataRoot: path, source: 'docker-daemon', availableGiB: 0, reason: 'inodes' };
    }
    samples.push({ dataRoot: path, availableGiB: kb / 1024 ** 2 });
  }
  lastAlert = null;
  return { ...samples.sort((a, b) => a.availableGiB - b.availableGiB)[0], source: 'docker-daemon', samples };
}

/**
 * Report the free space (in GiB) on the Docker daemon's data root.
 *
 * The Hive Mind isolation images are multiple gigabytes; when the nested daemon
 * has to pull one, it needs room for the extracted layers. This lets the
 * preflight predict a `no space left on device` failure (issue #1914) instead
 * of discovering it mid-pull. Resolves the daemon's real data root via
 * `docker info` and falls back to `/var/lib/docker`, then reads `df -Pk`.
 *
 * When the daemon path is hidden, use the mounted host state volume as a labelled fallback.
 * Never throws: returns `{ availableGiB, dataRoot }`, or `null` when the
 * information cannot be determined (no docker, no df, unparseable output).
 *
 * @param {boolean} [verbose] - Enable verbose logging
 * @returns {Promise<{availableGiB: number, dataRoot: string}|null>}
 */
export async function checkDockerDiskSpace(verbose = false, { requireRoot = false, image, socketMounted, containerized = inContainer, storageDriver, logger = console, getDollar = getCommandStreamDollar, snapshot = inContainer ? readHostSnapshot : null, readStores = selectedDisk } = {}) {
  // Recovery and snapshot callers do not run startup preflight. Their local
  // mount namespace cannot prove the backing store, even if df succeeds.
  // socketMounted refers to the optional DinD passthrough socket. A regular
  // worker with only /var/run/docker.sock still needs the daemon-side probe.
  const remote = (containerized && (socketMounted || requireRoot || image !== undefined)) || /^(tcp|ssh|https?):/.test(process.env.DOCKER_HOST || '');
  if (remote && image === undefined && requireRoot) image = getDockerIsolationImage();
  if (containerized && !remote) {
    const disk = await readStores(verbose).catch(() => null);
    const limiting = disk?.stores?.reduce((lowest, store) => (!lowest || store.availableBytes < lowest.availableBytes ? store : lowest), null);
    return limiting ? { availableGiB: limiting.availableBytes / 2 ** 30, dataRoot: limiting.freeScope } : null;
  }
  async function fallback() {
    if (requireRoot || !snapshot) return null;
    try {
      const disk = await snapshot('disk');
      return { availableGiB: disk.availableBytes / 2 ** 30, dataRoot: 'host state volume (Docker data root unavailable)' };
    } catch {
      return null;
    }
  }
  try {
    let dataRoot = '/var/lib/docker';
    try {
      const $ = await getDollar();
      const info = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) })`docker info --format ${'{{.DockerRootDir}}'}`;
      const root = (info.stdout?.toString() || '').trim();
      if (info.code === 0 && root) dataRoot = root;
      else if (remote) return unknown(logger, diagnoseFailure('Docker data root lookup', info).message);
      else if (requireRoot) return null;
    } catch (error) {
      if (remote) return unknown(logger, diagnoseFailure('Docker data root lookup', error).message);
      if (requireRoot) return null;
      // Daemon unreachable: fall back to the conventional data root. If df then
      // fails on it, try the host snapshot below.
    }
    const $ = await getDollar();
    if (remote) return await daemonDisk($, dataRoot, image, storageDriver, logger, requireRoot);
    const df = await probeCommand($, { mirror: false, signal: AbortSignal.timeout(DOCKER_CLI_TIMEOUT_MS) })`df -Pk ${dataRoot}`;
    const availableKb = parseDfAvailableKb(df.stdout?.toString());
    if (df.code !== 0 || availableKb === null) {
      if (image) return await daemonDisk($, dataRoot, image, storageDriver, logger, requireRoot);
      unknown(logger, diagnoseFailure('df for ' + dataRoot, df).message);
      // Issue #3469: the bot log said only "could not parse df output", which
      // cannot tell a missing data root (the daemon's path is not visible in
      // this container) from an unexpected df format.
      if (verbose) console.log(`[VERBOSE] isolation-runner: could not parse df output for Docker disk space (data root '${dataRoot}', df exit ${df.code ?? 'unknown'}, stdout ${JSON.stringify((df.stdout?.toString() || '').trim().split('\n').at(-1) || '')}, stderr ${JSON.stringify((df.stderr?.toString() || '').trim())})`);
      return fallback();
    }
    if (requireRoot) {
      const { volumeHealth } = await import('./recovery-volumes.mjs');
      const health = await volumeHealth(dataRoot);
      if (health.reason) return { availableGiB: health.reason === 'unknown' ? null : 0, reason: health.reason, dataRoot };
    }
    lastAlert = null;
    const availableGiB = availableKb / (1024 * 1024);
    if (verbose) console.log(`[VERBOSE] isolation-runner: Docker data root '${dataRoot}' has ${availableGiB.toFixed(1)} GiB free`);
    return { availableGiB, dataRoot };
  } catch (error) {
    if (remote || image) return unknown(logger, diagnoseFailure('Docker free space probe', error).message);
    if (verbose) console.log(`[VERBOSE] isolation-runner: df unavailable; Docker disk space unknown (${String(error?.message || error).split('\n')[0]})`);
    return fallback();
  }
}

/**
 * Available KiB in `df -Pk` output, or null. `df -P` guarantees one logical line
 * per filesystem (no wrapping); the last line is the data row:
 * Filesystem 1024-blocks Used Available Capacity Mount.
 */
export const parseDfAvailableKb = stdout => {
  const lines = String(stdout ?? '')
    .trim()
    .split('\n');
  const cols = (lines[lines.length - 1] || '').trim().split(/\s+/);
  if (lines.length < 2 || !/^\d+$/.test(cols[3] ?? '')) return null;
  return Number.isSafeInteger(Number(cols[3])) ? Number(cols[3]) : null;
};
