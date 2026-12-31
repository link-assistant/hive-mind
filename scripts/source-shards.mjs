// The baseline records the slower start-to-start interval (ms) for each
// default file in jobs 163817100136 and 163801790416. Discovery owns selection.
import { spawnSync } from 'node:child_process';
import { createReadStream, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getSelectedTests } from './run-tests.mjs';
import { selectSourceTestProfile } from './source-test-profile.mjs';

const baseline = JSON.parse(readFileSync(new URL('./source-test-baseline.json', import.meta.url)));
export const shards = ['unit-1', 'unit-2', 'unit-3', 'unit-4'];

export function integrationPartition(files) {
  for (const file of ['tests/test-ci-cd-templates-inventory.mjs', 'tests/test-feedback-lines-integration.mjs']) {
    if (!files.includes(file)) throw new Error('Missing GitHub integration test: ' + file);
  }
  if (new Set(files).size !== files.length) throw new Error('Duplicate GitHub integration test');
  return { name: 'github-integration', files };
}

export function partition(files, timings = baseline) {
  const selected = new Set(files);
  if (files.length !== selected.size) throw new Error('Duplicate source file');
  for (const file of Object.keys(timings)) if (!selected.has(file)) throw new Error('Missing baseline source test: ' + file);
  const weight = file => timings[file] ?? 1500;
  const parts = shards.map(name => ({ name, ms: 0, files: [] }));
  for (const file of [...files].sort((a, b) => weight(b) - weight(a))) {
    const part = parts.reduce((a, b) => (a.ms <= b.ms ? a : b));
    part.files.push(file);
    part.ms += weight(file);
  }
  for (const part of parts) {
    if (!part.files.length) throw new Error('Empty source shard');
    part.files.sort();
  }
  return parts;
}

export function verifyResults(parts, receipts, sha) {
  const expected = new Map(parts.map(part => [part.name, part.files]));
  for (const receipt of receipts) {
    const files = expected.get(receipt.name);
    if (!sha || receipt.sha !== sha || !files || !Array.isArray(receipt.results) || files.length !== receipt.results.length) throw new Error('Unexpected or incomplete receipt: ' + receipt.name);
    for (const [index, file] of files.entries()) {
      const result = receipt.results[index];
      if (result?.file !== file || result.code !== 0) throw new Error('Missing or unsuccessful exit: ' + file);
    }
    expected.delete(receipt.name);
  }
  if (expected.size) throw new Error('Missing results: ' + [...expected.keys()].join(', '));
}

export function checkJobs(env, defaultBranch) {
  const profile = selectSourceTestProfile({ eventName: env.GITHUB_EVENT_NAME, currentRef: env.GITHUB_REF, defaultBranch });
  const integrate = profile === 'default' && env.GITHUB_REF === 'refs/heads/' + defaultBranch && env.ENABLE_REAL_GITHUB_E2E === 'true';
  if (env.SOURCE_RESULT !== 'success' || env.INTEGRATION_RESULT !== (integrate ? 'success' : 'skipped')) throw new Error('Unexpected source or integration job result');
  return integrate;
}

// The aggregate VM independently reads every synthetic byte, with a fixed
// bound on decompressed data. No worker logs or credentials are transferred.
export async function verifyArchive(path, size = 513 * 1024 * 1024) {
  const sample = Buffer.alloc(65536, 97);
  let bytes = 0;
  await pipeline(createReadStream(path), createGunzip({ chunkSize: sample.length }), async function (source) {
    for await (const chunk of source) {
      bytes += chunk.length;
      if (bytes > size || !chunk.equals(sample.subarray(0, chunk.length))) throw new Error('Invalid synthetic stream');
    }
  });
  if (bytes !== size) throw new Error('Incomplete synthetic stream');
  return bytes;
}

async function verify(env) {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const integrated = checkJobs(env, event.repository.default_branch);
  console.log('GitHub integration: ' + (integrated ? 'passed' : 'skipped (requires enabled default branch)'));
  const parts = partition(await getSelectedTests({ suite: 'default' }));
  // Catch marker drift on PRs too, without ever running a live fixture there.
  const github = integrationPartition(await getSelectedTests({ suite: 'github-integration' }));
  if (integrated) parts.push(github);
  for (const name of ['link', 'network']) parts.push({ name, files: [name] });
  const archive = 'synthetic-513MiB.gz';
  const receipts = readdirSync(env.RESULTS)
    .filter(file => file !== archive)
    .map(file => JSON.parse(readFileSync(join(env.RESULTS, file), 'utf8')));
  verifyResults(parts, receipts, env.GITHUB_SHA);
  console.log('Retrieved synthetic bytes: ' + (await verifyArchive(join(env.RESULTS, archive))));
  for (const part of parts) console.log(part.name + ': ' + part.files.length + ' verified exits');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { LANE: name, GITHUB_SHA: sha, RECEIPT: receipt } = process.env;
  if (process.argv[2] === 'verify') await verify(process.env);
  else if (['link', 'network'].includes(name)) {
    const script = name === 'network' ? 'scripts/check-network-recovery.sh' : 'scripts/check-bot-state-with-link-cli.sh';
    const start = globalThis.performance.now();
    const child = spawnSync('bash', [script], { stdio: 'inherit' });
    const code = child.error || child.signal ? 1 : (child.status ?? 1);
    const ms = Math.round(globalThis.performance.now() - start);
    writeFileSync(receipt, JSON.stringify({ name, sha, results: [{ file: name, code, ms }] }), { flag: 'wx' });
    process.exitCode = code;
  } else throw new Error('Unknown test lane');
}
