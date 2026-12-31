/** Resolve launcher paths in the selected Docker daemon's filesystem. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { startDetachedDockerPull } from './pull-detached.mjs';
import { TASK_IMAGE_PULL_TIMEOUT_MS } from '../cli/tasks/image-refresh.mjs';

const execute = promisify(execFile);
const validPath = value => typeof value === 'string' && path.posix.isAbsolute(value) && path.posix.normalize(value) === value && !/[\0\r\n,:]/u.test(value);

export class DockerMountBackingError extends Error {
  constructor(source) {
    const sources = Array.isArray(source) ? [...new Set(source)] : source ? [source] : [];
    const formatSource = value => {
      const preview = value.length > 512 ? `${value.slice(0, 512)}…` : value;
      return JSON.stringify(preview).replace(/[`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character => `\\u{${character.codePointAt(0).toString(16)}}`);
    };
    const validSources = sources.filter(validPath);
    let label = '';
    if (validSources.length === 1) {
      label = ` for source ${formatSource(validSources[0])}`;
    } else if (validSources.length > 1) {
      label = ` for sources ${validSources.map(formatSource).join(', ')}`;
    }
    const noun = validSources.length > 1 ? 'sources' : 'source';
    super(`Docker mount backing could not be verified${label}. Persist the ${noun} in a root-container bind or volume visible to the selected local daemon before launching a task.`);
    this.code = 'MOUNT_BACKING';
    this.unmappedSources = validSources;
  }
}
const refused = source => new DockerMountBackingError(source);
const identity = info => `${info.dev}:${info.ino}:${info.isDirectory() ? 'directory' : 'file'}`;
const pullMissingImage = ({ image, env }) => startDetachedDockerPull(['pull', image], { timeoutMs: TASK_IMAGE_PULL_TIMEOUT_MS, spawnImpl: (binary, args, options) => spawn(binary, args, { ...options, env }) });

function verifyIdentities(actual, expected, mounts) {
  if (!Array.isArray(actual) || actual.length !== expected.length) throw refused();
  const mismatch = expected.findIndex((value, index) => value !== actual[index]);
  if (mismatch !== -1) throw refused(mounts[mismatch].source);
}

export function mapDockerMountSources(mounts, parentMounts) {
  if (!Array.isArray(parentMounts)) throw refused();
  const unmapped = [];
  const mapped = mounts.map(mount => {
    if (!validPath(mount.source) || !validPath(mount.target)) throw refused();
    const candidates = parentMounts.filter(parent => validPath(parent?.Destination) && (mount.source === parent.Destination || mount.source.startsWith(`${parent.Destination === '/' ? '' : parent.Destination}/`)));
    candidates.sort((left, right) => right.Destination.length - left.Destination.length);
    if (!candidates.length || (candidates[1] && candidates[0].Destination === candidates[1].Destination)) {
      unmapped.push(mount.source);
      return mount;
    }
    const parent = candidates[0];
    if (!['bind', 'volume'].includes(parent.Type) || !validPath(parent.Source)) {
      unmapped.push(mount.source);
      return mount;
    }
    return { ...mount, source: path.posix.join(parent.Source, path.posix.relative(parent.Destination, mount.source)) };
  });
  if (unmapped.length > 0) throw new DockerMountBackingError(unmapped);
  return mapped;
}

async function parentContainerId(io) {
  const handle = await io.open('/proc/self/mountinfo', 'r');
  try {
    const buffer = Buffer.alloc(128 * 1024);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size === buffer.length) throw refused();
    const ids = new Set([...buffer.toString('utf8', 0, size).matchAll(/\/containers\/([a-f0-9]{64})\/(?:hostname|hosts|resolv\.conf)\s/gu)].map(match => match[1]));
    if (ids.size !== 1) throw refused();
    return [...ids][0];
  } finally {
    await handle.close();
  }
}

/** No auth/history content is read. The read-only probe runs only stat, with
 * no network or image entrypoint, and compares actual device/inode identities.
 * A missing task image is pulled using the existing detached-pull lifecycle.
 * The probe itself never pulls. A wrong or inaccessible source
 * rejects launch instead of letting Docker create a private replacement.
 */
export async function resolveDockerIsolationMountSources({ mounts, image, env = process.env, run = execute, io = fs, pull = pullMissingImage }) {
  if (!Array.isArray(mounts) || mounts.length > 64 || typeof image !== 'string' || image.length > 512 || !/^[a-z0-9][^\s]*$/iu.test(image)) throw refused();
  if (!mounts.length) return [];
  const trace = stage => {
    if (env.HIVE_MIND_DOCKER_MOUNT_TRACE === '1') console.error(`[docker-mount-backing] ${stage}`);
  };
  const docker = async args => {
    const receipt = await run('docker', args, { env, maxBuffer: 128 * 1024, signal: AbortSignal.timeout(30_000) });
    if (typeof receipt?.stdout !== 'string' || receipt.signal || (receipt.code !== undefined && receipt.code !== 0)) throw refused();
    return receipt;
  };
  const snapshot = async () => {
    const result = [];
    for (const mount of mounts) {
      if (!validPath(mount.source) || !validPath(mount.target)) throw refused();
      const info = await io.lstat(mount.source, { bigint: true }).catch(() => {
        throw refused(mount.source);
      });
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw refused(mount.source);
      result.push(identity(info));
    }
    return result;
  };
  try {
    trace('checking local daemon');
    const endpoint = (env.DOCKER_CONTEXT ? null : env.DOCKER_HOST) || JSON.parse((await docker(['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}'])).stdout);
    // Device/inode comparison attests a common local kernel; it must not be
    // mistaken for identity across unrelated remote Docker hosts.
    if (typeof endpoint !== 'string' || !endpoint.startsWith('unix:///')) throw refused();
    const expected = await snapshot();
    trace('checking local image');
    const inspectImage = async () => {
      const { stdout } = await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
      if (!/^sha256:[a-f0-9]{64}$/u.test(stdout.trim())) throw refused();
      return stdout.trim();
    };
    let imageId;
    try {
      imageId = await inspectImage();
    } catch (error) {
      const message = error?.stderr?.trim();
      if (error?.signal || error?.code !== 1 || !['Error: No such image: ', 'Error response from daemon: No such image: '].some(prefix => message === prefix + image)) throw refused();
      await pull({ image, env });
      imageId = await inspectImage();
    }
    const verify = async candidates => {
      const name = `hive-mount-probe-${randomUUID()}`;
      const label = 'hive-mind.mount-probe=' + name;
      const args = ['run', '--rm', '--name', name, '--label', label, '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '32', '--ulimit', 'data=1073741824:1073741824', '--env', 'NODE_OPTIONS=', '--entrypoint', 'node'];
      for (const [index, candidate] of candidates.entries()) args.push('--mount', `type=bind,source=${candidate.source},target=/__hive_mount_probe/${index},readonly`);
      args.push(imageId, '--max-old-space-size=64', '-e', 'const fs=require("node:fs");console.log(JSON.stringify(Array.from({length:Number(process.argv[1])},(_,index)=>{const s=fs.statSync("/__hive_mount_probe/"+index,{bigint:true});return `${s.dev}:${s.ino}:${s.isDirectory()?"directory":"file"}`;})));', String(candidates.length));
      try {
        const { stdout } = await docker(args);
        verifyIdentities(JSON.parse(stdout), expected, mounts);
      } catch (error) {
        // --rm takes care of normal exits. After client interruption, only
        // reap the container with our random label, by its immutable ID.
        try {
          const { stdout } = await docker(['ps', '-aq', '--no-trunc', '--filter', 'label=' + label, '--filter', 'name=^/' + name + '$']);
          const id = stdout.trim();
          if (id && (!/^[a-f0-9]{64}$/u.test(id) || (await docker(['rm', '-f', '--', id])).stdout.trim() !== id)) throw refused();
        } catch {
          trace('probe cleanup unconfirmed');
          throw Object.assign(refused(), { cleanupUnconfirmed: true });
        }
        throw error;
      }
    };
    let resolved = mounts;
    try {
      trace('probing input sources');
      await verify(resolved);
    } catch (error) {
      if (error?.cleanupUnconfirmed) throw error;
      trace('translating rejected input sources');
      const id = await parentContainerId(io);
      const { stdout } = await docker(['inspect', '--type', 'container', '--format', '{{json .Mounts}}', id]);
      resolved = mapDockerMountSources(mounts, JSON.parse(stdout));
      trace('probing mapped sources');
      await verify(resolved);
    }
    verifyIdentities(await snapshot(), expected, mounts);
    trace('verified');
    return resolved;
  } catch (error) {
    trace('rejected');
    // Docker errors can contain operator paths and registry diagnostics.
    throw error instanceof DockerMountBackingError ? error : refused();
  }
}
