/**
 * Which hive-mind image a Formal AI draft runs, and pulling it reliably.
 *
 * `docker run konard/hive-mind:latest` used to pull implicitly, once. A Docker
 * Hub timeout (`context deadline exceeded`) then failed the draft before solve
 * started, and `:latest` meant the container could run a different hive-mind
 * than the scripts checked out next to it. The image is now the tag of the
 * checked-out `package.json` version, pulled explicitly with retries. A tag
 * that is not published yet fails without selecting another image. Missing or
 * invalid versions require an explicit override; no image is chosen implicitly.
 * Transient failures retry the same selection. Override routing is not authentication.
 *
 * @module formal-ai-draft-image
 */

import { isRetryableConnectionError } from '../network/retry.mjs';

export const HIVE_MIND_IMAGE_REPOSITORY = 'konard/hive-mind';

/** Waits between pull attempts: 15 s, 30 s, 1 min, 2 min. */
export const PULL_RETRY_DELAYS_MS = Object.freeze([15_000, 30_000, 60_000, 120_000]);

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Select an explicit override or the checked-out version, without an implicit latest.
 *
 * @param {object} params
 * @param {string} [params.override] an explicit image, routed as given without authenticating it
 * @param {string} [params.version] the checked-out package version
 * @returns {{image: string, fallback: null}}
 * @throws {Error} DRAFT_IMAGE_SELECTION_UNAVAILABLE when neither selection is available
 */
export function resolveDraftImages({ override, version } = {}) {
  const explicit = String(override || '').trim();
  if (explicit && /^(?:[A-Za-z0-9]|\[)[A-Za-z0-9._:/\]-]*(?:@sha256:[a-f0-9]{64})?$/u.test(explicit) && !explicit.includes('://')) return { image: explicit, fallback: null };
  const pinned = String(version || '').trim();
  if (explicit || !SEMVER.test(pinned)) {
    const error = new Error('A valid selected image version or explicit image override is required.');
    error.code = 'DRAFT_IMAGE_SELECTION_UNAVAILABLE';
    throw error;
  }
  return { image: `${HIVE_MIND_IMAGE_REPOSITORY}:${pinned}`, fallback: null };
}

// A denied registry may deliberately conceal whether the repository exists.
export function classifyPullFailure(output) {
  const message = String(output || '');
  if (/denied|unauthorized|forbidden|authentication required|may require .*login|insufficient.scope/i.test(message)) return 'denied';
  if (/manifest unknown|manifest for .* not found|name unknown/i.test(message)) return 'missing';
  if (isRetryableConnectionError({ message }) || /request canceled while waiting for connection|deadline exceeded|timed? ?out|timeout|toomanyrequests|rate limit|temporar(?:y|ily)|connection (?:refused|reset)|unexpected EOF|network is unreachable|\b(?:408|429|5\d\d)\b/i.test(message)) return 'transient';
  return 'unknown';
}

const diagnostics = {
  denied: 'pull access denied',
  missing: 'manifest unknown',
  unknown: 'unconfirmed Docker pull failure',
  transient: 'registry temporarily unavailable',
};

export function imageAtPullDigest(image, output) {
  const lines = String(output)
    .split(/\r?\n/)
    .filter(line => line.startsWith('Digest:'));
  const digest = lines.length === 1 && /^Digest: (sha256:[a-f0-9]{64})$/u.exec(lines[0])?.[1];
  const [ref, selected] = image.split('@');
  if (!digest || (selected && selected !== digest)) throw Object.assign(new Error('Docker did not confirm the selected image digest.'), { code: 'DRAFT_IMAGE_RECEIPT_UNCONFIRMED' });
  return { digest, reference: ref.replace(/:[^/:]+$/u, '') + '@' + digest };
}

const deadlineError = () => Object.assign(new Error('The draft deadline expired before a verified image was available.'), { code: 'DRAFT_IMAGE_DEADLINE' });

/**
 * `docker pull image`, retried after each delay in `delays` on a transient failure.
 *
 * @param {object} params
 * @param {string} params.image
 * @param {(args: string[]) => Promise<{code: number, output: string}>} params.run
 * @param {(ms: number) => Promise<void>} params.sleep
 * @param {number[]} [params.delays]
 * @param {(message: string) => void} [params.log]
 * @param {number} [params.deadlineAtMs] absolute attempt deadline
 * @returns {Promise<{ok: true, attempts: number} | {ok: false, missing: boolean, attempts: number, error: string}>}
 */
export async function pullImageWithRetry({ image, run, sleep, delays = PULL_RETRY_DELAYS_MS, log = console.log, deadlineAtMs = Infinity }) {
  for (let attempt = 1; ; attempt++) {
    if (Date.now() >= deadlineAtMs) throw deadlineError();
    const { code, output, signal } = await run(['pull', image]);
    if (code === 0 && !signal) return { ok: true, attempts: attempt };
    const cause = signal ? 'unknown' : classifyPullFailure(output);
    // Registry responses may include signed URLs. Keep only known diagnostics.
    const error = cause === 'transient' ? /context deadline exceeded|TLS handshake timeout/iu.exec(output)?.[0] || diagnostics.transient : diagnostics[cause];
    if (cause !== 'transient' || attempt > delays.length) return { ok: false, cause, missing: cause === 'missing', attempts: attempt, error };
    const delay = delays[attempt - 1];
    if (Date.now() + delay >= deadlineAtMs) throw deadlineError();
    log(`docker pull ${image} failed (${error}); retrying in ${Math.round(delay / 1000)} s (attempt ${attempt + 1} of ${delays.length + 1})`);
    await sleep(delay);
  }
}

/**
 * Pull the image a draft runs and return its name.
 *
 * @param {object} params
 * @param {string} [params.override]
 * @param {string} [params.version]
 * @param {(args: string[]) => Promise<{code: number, output: string}>} params.run
 * @param {(ms: number) => Promise<void>} params.sleep
 * @param {number[]} [params.delays]
 * @param {(message: string) => void} [params.log]
 * @param {number} [params.deadlineAtMs] absolute attempt deadline
 * @returns {Promise<string>} the image that was pulled
 */
export async function pullDraftImage({ override, version, run, sleep, delays = PULL_RETRY_DELAYS_MS, log = console.log, deadlineAtMs = Infinity }) {
  const { image } = resolveDraftImages({ override, version });
  const pulled = await pullImageWithRetry({ image, run, sleep, delays, log, deadlineAtMs });
  if (pulled.ok) return image;
  const denied = pulled.cause === 'denied';
  const code = denied ? 'DRAFT_IMAGE_ACCESS_DENIED' : pulled.missing ? 'DRAFT_IMAGE_UNAVAILABLE' : 'DRAFT_IMAGE_PULL_FAILED';
  let message = `[${code}] Could not pull ${image} after ${pulled.attempts} attempt${pulled.attempts === 1 ? '' : 's'}: ${pulled.error}`;
  if (pulled.missing || denied) {
    const remedy = denied || String(override || '').trim() ? "Verify the image reference and the runner's registry access, then rerun the draft." : 'Publish the versioned release image or specify a compatible image through the image input or FORMAL_AI_DRAFT_IMAGE, then rerun the draft.';
    message += `. ${remedy}`;
  }
  const error = new Error(message);
  Object.assign(error, { code, image, attempts: pulled.attempts });
  throw error;
}
