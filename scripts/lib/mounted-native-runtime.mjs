/** Copy the exact root-image CLI and its loader into an offline peer fixture. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

// Resolve npm's launcher symlink before looking for the installed libraries.
// Published versions have used both src/hive.mjs and src/cli/hive.mjs.
export async function installedHiveSource(launcher) {
  const directory = path.dirname(await fs.realpath(launcher));
  return path.basename(directory) === 'cli' ? path.dirname(directory) : directory;
}

export function assertMountedClaudeVersion(label, expected = process.env.HIVE_MIND_CLAUDE_CODE_VERSION) {
  assert.match(label, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? \(Claude Code\)$/u);
  if (expected) assert.equal(label, `${expected} (Claude Code)`, 'Installed Claude differs from the configured image version.');
}
const digest = async filename => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename, { highWaterMark: 65536 })) hash.update(chunk);
  return hash.digest('hex');
};

export async function prepareMountedNativeRuntime(entrypoint, runtime, basename) {
  assert.match(basename, /^[a-z]+$/u);
  await fs.mkdir(path.join(runtime, 'lib'), { mode: 0o700 });
  const nativeHash = await digest(entrypoint);
  await fs.copyFile(entrypoint, path.join(runtime, basename));
  await fs.chmod(path.join(runtime, basename), 0o700);
  assert.equal(await digest(path.join(runtime, basename)), nativeHash);
  const { stdout } = await execute('ldd', [entrypoint], { maxBuffer: 65536, signal: AbortSignal.timeout(15_000) });
  const libraries = [...new Set([...stdout.matchAll(/(?:=>\s*)?(\/(?:usr\/)?lib[^\s]*)\s+\(0x[0-9a-f]+\)/gu)].map(match => match[1]))];
  const loader = libraries.find(filename => /^ld-linux[^/]*\.so\./u.test(path.basename(filename)));
  assert.ok(loader && libraries.length < 32, 'Native runtime dependencies are incomplete.');
  const basenames = new Set();
  for (const filename of libraries) {
    const name = path.basename(filename);
    assert.ok(!basenames.has(name), 'Ambiguous native runtime dependency.');
    basenames.add(name);
    await fs.copyFile(filename, path.join(runtime, 'lib', name));
    await fs.chmod(path.join(runtime, 'lib', name), 0o500);
  }
  return `/__native_runtime/lib/${path.basename(loader)} --library-path /__native_runtime/lib /__native_runtime/${basename}`;
}

const DELEGATED_CGROUP_REFUSAL = /cannot enter cgroupv2 "[^"]*" with domain controllers -- it is in (?:threaded|domain threaded|an invalid state)/u;

/**
 * Memory bound for disposable gate peers on the selected daemon. Docker-in-Docker
 * images built on box-dind start the nested dockerd without moving the
 * container's root cgroup processes into a leaf, so runc leaves the nested
 * `docker` parent threaded and refuses every launch-time memory controller
 * (also recorded for --cpus in issue #2801). Production applies configured
 * limits after launch with `docker update` and reports failures, so peers on
 * such a daemon keep only their finite data ulimit, and the gate says so. Any
 * other probe failure stays fatal.
 */
export async function peerMemoryArgs({ docker, image, bytes, experimental = false, log = message => console.log(message) }) {
  if (experimental) return ['--cgroup-parent', '/'];
  const name = `hive-memory-probe-${randomUUID()}`;
  let launchFailure;
  try {
    await docker(['run', '--pull', 'never', '--name', name, '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', String(bytes), '--entrypoint', 'sh', image, '-c', 'exit 0']);
  } catch (error) {
    launchFailure = error ?? new Error('Docker memory probe failed without a diagnostic.');
  }
  // A failed run can still have created the container. Only accept absence
  // when the daemon identifies this exact disposable peer.
  try {
    await docker(['rm', '--force', name]);
  } catch (error) {
    const diagnostic = String(error?.stderr ?? '').trim();
    if (diagnostic !== `Error response from daemon: No such container: ${name}` && diagnostic !== `No such container: ${name}`) {
      const message = `Docker memory probe cleanup unconfirmed for ${name}.`;
      if (launchFailure !== undefined) throw new AggregateError([launchFailure, error], message, { cause: error });
      throw new Error(message, { cause: error });
    }
  }
  if (launchFailure === undefined) return ['--memory', String(bytes)];
  if (!DELEGATED_CGROUP_REFUSAL.test(String(launchFailure.stderr ?? ''))) throw launchFailure;
  log('INFO: this daemon has no delegated cgroup v2 memory domain (nested box-dind); peers keep their finite data ulimit instead of --memory.');
  return [];
}
