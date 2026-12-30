#!/usr/bin/env node

/**
 * Pre-seed the nested Docker daemon of a Hive Mind DinD container with an image
 * already present on the host, so `--isolation docker` tasks reuse it instead
 * of re-downloading a full copy inside the container.
 *
 * Why this is needed
 * ------------------
 * In our DinD deployment the Telegram bot runs inside `konard/hive-mind-dind`
 * with a *nested* dockerd. When a task launches `docker run konard/hive-mind-dind:...`
 * that `docker run` talks to the nested daemon, whose image store starts empty
 * (the deploy wipes `/var/lib/docker` before `docker commit`). Docker therefore
 * reports "Unable to find image ... locally" and pulls a fresh multi-gigabyte
 * copy on the first task — even though the host's outer daemon already has the
 * exact image. See https://github.com/link-assistant/hive-mind/issues/1879.
 *
 * This script copies the host image into the nested daemon via
 * `docker save | docker exec -i <container> docker load`. Run it once after the
 * container starts (and again after the host image is updated). Once the image
 * is in the nested daemon, isolated tasks reuse it automatically: start-command's
 * native Docker backend runs `docker run` with Docker's default "missing" pull
 * policy, so a locally present image is never re-pulled (issue #1914).
 *
 * Prefer the automatic path. This script is a manual fallback. The durable fix
 * is to let box's host-image passthrough seed the nested daemon on boot by
 * bind-mounting the host Docker socket into the bot container:
 *   -v /var/run/docker.sock:/var/run/host-docker.sock:ro
 *   -e DIND_HOST_PASSTHROUGH_IMAGES="konard/hive-mind konard/hive-mind-dind"
 * See docs/DOCKER.md ("Host-image passthrough"). Use this script when you cannot
 * change the deployment or need to seed an already-running container immediately.
 *
 * Usage:
 *   node scripts/preload-dind-isolation-image.mjs [--container hive-mind] [--image konard/hive-mind-dind:latest] [--verbose]
 *
 * Defaults match the standard server deployment (container `hive-mind`, image
 * `konard/hive-mind-dind:latest`). Environment overrides:
 *   PRELOAD_CONTAINER, PRELOAD_IMAGE
 */

import { spawnSync } from 'node:child_process';
import { confirmedDockerOutput, dockerObjectAbsent } from '../src/lib/docker/receipt.mjs';

function parseArgs(argv) {
  const opts = {
    container: process.env.PRELOAD_CONTAINER || 'hive-mind',
    image: process.env.PRELOAD_IMAGE || 'konard/hive-mind-dind:latest',
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--container' || arg === '-c') opts.container = argv[++i];
    else if (arg.startsWith('--container=')) opts.container = arg.slice('--container='.length);
    else if (arg === '--image' || arg === '-i') opts.image = argv[++i];
    else if (arg.startsWith('--image=')) opts.image = arg.slice('--image='.length);
    else if (arg === '--verbose' || arg === '-v') opts.verbose = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown option. See --help.');
  }
  return opts;
}

function log(verbose, ...args) {
  if (verbose) console.log('[preload]', ...args);
}

function run(command, args, { capture = false } = {}) {
  return spawnSync(command, args, {
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf-8',
    timeout: capture ? 30000 : 3600000,
  });
}

function printHelp() {
  console.log(`Pre-seed a Hive Mind DinD container's nested Docker daemon with a host image.

Usage:
  node scripts/preload-dind-isolation-image.mjs [options]

Options:
  -c, --container <name>   Target container name (default: hive-mind)
  -i, --image <ref>        Image reference to copy (default: konard/hive-mind-dind:latest)
  -v, --verbose            Verbose output
  -h, --help               Show this help

See https://github.com/link-assistant/hive-mind/issues/1879`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return 0;
  }

  const { container, image, verbose } = opts;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container ?? '') || !/^[a-zA-Z0-9[][a-zA-Z0-9_./:@[\]-]*$/.test(image ?? '')) throw new Error('Invalid or missing Docker container or image. See --help.');
  const inspect = (kind, ref, prefix = []) => {
    const result = run('docker', [...prefix, kind, 'inspect', '--format', '{{.Id}}', ref], { capture: true });
    const receipt = { ...result, code: result.status };
    if (kind === 'image' && !result.error && dockerObjectAbsent(kind, ref, receipt)) return null;
    const id = result.stdout?.trim();
    if (!confirmedDockerOutput(receipt) || !(kind === 'container' ? /^[a-f0-9]{64}$/ : /^sha256:[a-f0-9]{64}$/).test(id)) {
      const stage = prefix.length ? 'nested' : 'host';
      throw new Error(`Cannot verify ${stage} ${kind} ${ref} (${result.error?.code ?? result.signal ?? result.status}). Check Docker access and inspect output.`);
    }
    return id;
  };
  const target = inspect('container', container);
  const nested = ['exec', target, 'docker'];
  let expected = inspect('image', image);
  if (!expected) {
    log(verbose, `Pulling missing image ${image} on the host`);
    if (run('docker', ['pull', image]).status !== 0) throw new Error('Host image pull failed. Inspect before retrying.');
    expected = inspect('image', image);
    if (!expected) throw new Error('Could not verify host image after pull.');
  }
  if (inspect('image', image, nested) === expected) {
    console.log(`>>> Nested daemon already has '${image}' at ${expected}. Nothing to do.`);
    return 0;
  }

  // Use positional parameters and require both commands to finish. Do not
  // replay a partial stream. Check both stores for tag movement after loading.
  log(verbose, `Streaming ${expected} into ${target}`);
  const result = run('bash', ['-o', 'pipefail', '-c', 'docker save "$1" | docker exec -i "$2" docker load', 'preload', image, target]);
  if (result.status !== 0) throw new Error('Image copy failed. Inspect both daemons before retrying.');
  if (inspect('image', image, nested) !== expected || inspect('image', image) !== expected || inspect('container', container) !== target) throw new Error('Image or container identity changed during preload. Check both daemons.');
  console.log(`>>> Done. Nested daemon now has '${image}'.`);
  console.log('>>> Isolated tasks now reuse it automatically (native docker backend pulls only when missing).');
  console.log('>>> Tip: to seed automatically on boot, mount the host socket into the bot container:');
  console.log('>>>   -v /var/run/docker.sock:/var/run/host-docker.sock:ro \\');
  console.log('>>>   -e DIND_HOST_PASSTHROUGH_IMAGES="konard/hive-mind konard/hive-mind-dind"');
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
