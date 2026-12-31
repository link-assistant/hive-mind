#!/usr/bin/env node

/**
 * Keep the task image current, and say which one ran.
 *
 * Issue #2247 (H1). All three 2026-09-13 `solve --model formal-ai` tasks printed
 * `🚀 solve v2.22.0` on line 6 of their logs. v2.28.1 had been released at
 * 16:59Z; the first task started at 18:50Z. Everything merged in between was
 * inactive, including the fixes those very tasks needed.
 *
 * The drift has one cause and one aggravating factor:
 *
 *   - `resolveDockerIsolationImageTag` defaults to `latest`
 *     (`lib/cli/hive/mind-image.mjs`), and start-command's Docker backend runs
 *     `docker run` with Docker's default `missing` pull policy. A `latest`
 *     pulled a week ago is "present", so it is reused forever. Reuse is what
 *     issue #1879 asked for and it stays: this module refreshes a *mutable*
 *     reference before the container is created, which is a manifest check
 *     against the registry, not a re-download, when the local copy is current.
 *   - Nothing recorded which image ran, so the drift was invisible. Every
 *     refresh resolves the digest, and the digest travels into the task through
 *     {@link TASK_IMAGE_ENV} so the session comment can state it.
 *
 * Immutable release tags and explicit `@sha256:` references normally reuse the
 * local copy (#1879). In managed DinD deployments, compare the nested daemon's
 * image ID with the host's prepared image to also detect a retagged custom image.
 *
 * Refreshing never fails a task. A registry that cannot be reached leaves the
 * local image in place; the digest is still read and reported, so the comment
 * names the image that actually ran rather than the one that should have.
 *
 * @see https://github.com/link-assistant/hive-mind/issues/2247
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { startDetachedDockerPull } from '../../docker/pull-detached.mjs';

const execFileAsync = promisify(execFile);

/** How the launcher tells the task which image it is running inside. */
export const TASK_IMAGE_ENV = Object.freeze({ image: 'HIVE_MIND_TASK_IMAGE', digest: 'HIVE_MIND_TASK_IMAGE_DIGEST' });

/** Operator override: `auto` (default), `always`, or `never`. */
export const TASK_IMAGE_PULL_POLICY_ENV = 'HIVE_MIND_DOCKER_ISOLATION_PULL';

/** Tags whose contents change under the same name. */
export const MUTABLE_IMAGE_TAGS = Object.freeze(['latest', 'main', 'master', 'edge', 'nightly', 'dev']);

/** A `docker pull` of a current image is a manifest check; allow time for new layers. */
export const TASK_IMAGE_PULL_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Split `repo[:tag][@sha256:…]` into its parts.
 *
 * The registry host may carry a port (`ghcr.io:443/x/y`), so the tag separator
 * is looked for after the last `/`.
 *
 * @param {string} reference
 * @returns {{name: string, tag: string|null, digest: string|null}}
 */
export const parseImageReference = reference => {
  const text = String(reference || '').trim();
  if (!text) return { name: '', tag: null, digest: null };
  const [withoutDigest, digest = null] = text.split('@');
  const lastSlash = withoutDigest.lastIndexOf('/');
  const colon = withoutDigest.indexOf(':', lastSlash + 1);
  if (colon === -1) return { name: withoutDigest, tag: null, digest };
  return { name: withoutDigest.slice(0, colon), tag: withoutDigest.slice(colon + 1) || null, digest };
};

/**
 * @param {string} reference
 * @returns {boolean} whether the same reference can point at different bits tomorrow
 */
export const isMutableImageReference = reference => {
  const { name, tag, digest } = parseImageReference(reference);
  if (!name) return false;
  if (digest) return false;
  // An untagged reference is `:latest` by Docker's own default.
  if (!tag) return true;
  return MUTABLE_IMAGE_TAGS.includes(tag.toLowerCase());
};

/** @returns {'auto'|'always'|'never'} */
export const resolveTaskImagePullPolicy = (env = process.env) => {
  const raw = String(env?.[TASK_IMAGE_PULL_POLICY_ENV] || '')
    .trim()
    .toLowerCase();
  if (raw === 'always' || raw === 'never') return raw;
  return 'auto';
};

/**
 * @param {Object} params
 * @param {string} params.image
 * @param {Object} [params.env]
 * @returns {{pull: boolean, reason: string}}
 */
export const shouldPullTaskImage = ({ image, env = process.env } = {}) => {
  const policy = resolveTaskImagePullPolicy(env);
  if (policy === 'never') return { pull: false, reason: `${TASK_IMAGE_PULL_POLICY_ENV}=never` };
  if (policy === 'always') return { pull: true, reason: `${TASK_IMAGE_PULL_POLICY_ENV}=always` };
  if (!image) return { pull: false, reason: 'no image to refresh' };
  if (isMutableImageReference(image)) return { pull: true, reason: 'the tag is mutable and can drift from the registry' };
  return { pull: false, reason: 'the reference is pinned, checking the local image' };
};

/** One line naming the image a task ran inside. */
export const describeTaskImage = ({ image, digest } = {}) => {
  if (!image) return digest ? String(digest) : 'unknown';
  return digest && !String(image).includes('@') ? `${image}@${digest}` : String(image);
};

const runDocker = async (args, { timeoutMs = TASK_IMAGE_PULL_TIMEOUT_MS } = {}) => {
  // #3207. Keep a timed-out pull detached to avoid holding a layer lease.
  const result = args[0] === 'pull' ? await startDetachedDockerPull(args, { timeoutMs }) : await execFileAsync('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  return { code: 0, stdout: result.stdout };
};

async function checkedDocker(run, args, timeoutMs) {
  try {
    const result = await run(args, { timeoutMs });
    if (result?.code === 0 && !result.signal && !result.killed && !result.timedOut) return result;
    throw result;
  } catch (error) {
    return { error: diagnoseFailure('docker ' + args[0], error).message };
  }
}

function repository(name) {
  const parts = name.split('/');
  if (parts.length === 1 || (!/[.:]/.test(parts[0]) && parts[0] !== 'localhost')) parts.unshift('docker.io');
  if (parts[0] === 'index.docker.io') parts[0] = 'docker.io';
  if (parts[0] === 'docker.io' && parts.length === 2) parts.splice(1, 0, 'library');
  return parts.join('/');
}

// RepoDigests may contain aliases from unrelated registries or several
// manifests for a single local image. Only attribute a unique match.
const inspectTaskImage = async ({ image, run = runDocker, timeoutMs = 60_000 } = {}) => {
  // Docker may return an untyped list or omit RepoDigests for local builds.
  // A template join requires []string and can lose the valid local ID.
  const result = await checkedDocker(run, ['image', 'inspect', '--format', '{{.Id}}\t{{range $i, $entry := index . "RepoDigests"}}{{if $i}},{{end}}{{$entry}}{{end}}', image], timeoutMs);
  const line = String(result.stdout ?? '').replace(/\r?\n$/, '');
  const match = /^(sha256:[a-f0-9]{1,64})\t([^\t\r\n]*)$/.exec(line);
  if (result.error || !match) return { imageId: null, digest: null, source: null, error: result.error || 'Invalid docker image inspect output' };
  const [, imageId, entries] = match;
  const { name, digest } = parseImageReference(image);
  const matches = new Set();
  for (const entry of entries.split(',')) {
    const [repo, sha, extra] = entry.trim().split('@');
    if (extra === undefined && repository(repo) === repository(name) && /^sha256:[a-f0-9]{64}$/.test(sha) && (!digest || sha === digest)) matches.add(sha);
  }
  if (matches.size === 1) return { imageId, digest: [...matches][0], source: 'repository' };
  return { imageId, digest: imageId, source: 'image-id' };
};

export const readTaskImageDigest = async options => {
  const { digest, source } = await inspectTaskImage(options);
  return { digest, source };
};

/** Refreshes already done in this process, keyed by image reference. */
const refreshed = new Map();

/** Test seam: forget what this process has already refreshed. */
export const resetTaskImageRefreshCache = () => refreshed.clear();

/**
 * Bring the task image up to date and resolve its digest.
 *
 * Once per process per reference: a `hive` loop launches many tasks, and the
 * registry check belongs at the start of the run, not in front of every task.
 *
 * @param {Object} params
 * @param {string} params.image
 * @param {Object} [params.env]
 * @param {Function} [params.run] - `(args, {timeoutMs}) => {code, stdout, stderr}`
 * @param {Function} [params.log] - `(message) => void`
 * @param {number} [params.timeoutMs]
 * @param {boolean} [params.force] - ignore the per-process cache
 * @returns {Promise<{image: string, digest: string|null, digestSource: string|null, pulled: boolean, reason: string, error: string|null}>}
 */
export const refreshTaskImage = async ({ image, env = process.env, run = runDocker, log = null, timeoutMs = TASK_IMAGE_PULL_TIMEOUT_MS, force = false } = {}) => {
  if (!image) return { image: '', digest: null, digestSource: null, pulled: false, reason: 'no image to refresh', error: null };
  const say = async message => {
    try {
      if (typeof log === 'function') await log(message);
    } catch {
      console.warn('Task image logging failed');
    }
  };
  const policy = resolveTaskImagePullPolicy(env);
  const expectedImageId = image === env?.HIVE_MIND_DOCKER_ISOLATION_IMAGE ? env.HIVE_MIND_DOCKER_ISOLATION_IMAGE_ID : null;
  const cached = refreshed.get(image);
  let decision = shouldPullTaskImage({ image, env });
  let inspected;
  if (!force && cached?.pulled && cached.policy === policy && cached.expectedImageId === expectedImageId && cached.run === run) {
    inspected = await inspectTaskImage({ image, run });
    if (inspected.imageId === cached.imageId && inspected.digest === cached.digest) {
      decision = { pull: false, reason: 'this image was already refreshed during this run' };
    }
  }
  if (!decision.pull && policy === 'auto' && expectedImageId && !parseImageReference(image).digest) {
    inspected ??= await inspectTaskImage({ image, run });
    if (inspected.imageId !== expectedImageId) decision = { pull: true, reason: 'the local daemon does not have the task image prepared by deploy' };
  }
  let error = null;
  let pulled = false;
  if (decision.pull) {
    refreshed.delete(image);
    await say(`🐳 Refreshing task image ${image} (${decision.reason})`);
    const result = await checkedDocker(run, ['pull', image], timeoutMs);
    error = result.error ?? null;
    pulled = !error;
    inspected = undefined;
  } else {
    await say(`🐳 Task image ${image} is not refreshed (${decision.reason})`);
  }
  const { digest, source, imageId, error: inspectError } = inspected ?? (await inspectTaskImage({ image, run }));
  const mismatch = expectedImageId && imageId && expectedImageId !== imageId;
  error = [error, inspectError, mismatch && 'Local image differs from the image prepared by deploy'].filter(Boolean).join(' | ') || null;
  if (error) await say(`⚠️ Could not refresh or verify task image ${image}: ${error}`);
  const outcome = { image, imageId, digest, digestSource: source, pulled, reason: decision.reason, error };
  if (cached?.run === run && imageId && imageId !== cached.imageId) {
    outcome.warning = `Worker image replaced (${cached.imageId} → ${imageId}). Recheck the effective configuration in the launched worker. Existing workers retain their previous image until restart.`;
    await say(outcome.warning);
  }
  if (digest) await say(`🐳 Task image ${describeTaskImage({ image, digest })}${pulled && !error ? ' (refreshed)' : ''}`);
  // A local observation can detect a retag but cannot satisfy a future pull.
  if (!error && digest && (pulled || !cached?.pulled || policy !== cached.policy || cached.imageId !== imageId)) refreshed.set(image, { policy, expectedImageId, run, imageId, digest, pulled });
  return outcome;
};

/**
 * The environment entries that tell the task which image it is running inside.
 *
 * @param {{image: string, digest: string|null}|null} provenance
 * @returns {Object}
 */
export const buildTaskImageProvenanceEnv = (provenance = null) => {
  if (!provenance?.image) return {};
  const entries = { [TASK_IMAGE_ENV.image]: provenance.image, [TASK_IMAGE_ENV.digest]: provenance.digest || null };
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value));
};

/**
 * Read back what the launcher published, from inside the task.
 *
 * @param {Object} [env]
 * @returns {{image: string|null, digest: string|null}|null}
 */
export const readTaskImageProvenance = (env = process.env) => {
  const image = String(env?.[TASK_IMAGE_ENV.image] || '').trim() || null;
  const digest = String(env?.[TASK_IMAGE_ENV.digest] || '').trim() || null;
  if (!image && !digest) return null;
  return { image, digest };
};

export default {
  buildTaskImageProvenanceEnv,
  describeTaskImage,
  isMutableImageReference,
  MUTABLE_IMAGE_TAGS,
  parseImageReference,
  readTaskImageDigest,
  readTaskImageProvenance,
  refreshTaskImage,
  resetTaskImageRefreshCache,
  resolveTaskImagePullPolicy,
  shouldPullTaskImage,
  TASK_IMAGE_ENV,
  TASK_IMAGE_PULL_POLICY_ENV,
  TASK_IMAGE_PULL_TIMEOUT_MS,
};
