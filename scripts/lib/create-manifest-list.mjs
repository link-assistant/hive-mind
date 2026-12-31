// All four release matrices produce one digest per Linux architecture.
// A buildx digest may describe an index with attestations, or one image.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const { IMAGE_NAME: image, DOCKER_METADATA_OUTPUT_JSON: metadata, DIGESTS_DIR: directory = '/tmp/digests', DRY_RUN: dryRun } = process.env;
const tools = ['buildx', 'imagetools'];
const inspect = (ref, ...options) => JSON.parse(execFileSync('docker', [...tools, 'inspect', ...options, ref], { encoding: 'utf8' }));

function images(ref) {
  const value = inspect(ref, '--raw');
  if (value.schemaVersion !== 2) throw new Error('Invalid Docker manifest schema');
  if (Array.isArray(value.manifests)) {
    return value.manifests.filter(entry => entry.annotations?.['vnd.docker.reference.type'] !== 'attestation-manifest');
  }
  if (!ref.includes('@sha256:') || !value.config?.digest) throw new Error('Expected a multi-platform index');
  const { os, architecture } = inspect(ref, '--format', '{{json .Image}}');
  return [{ digest: ref.split('@')[1], platform: { os, architecture } }];
}

function platforms(entries) {
  const result = new Map();
  for (const { digest, platform } of entries) {
    if (platform?.os !== 'linux' || !['amd64', 'arm64'].includes(platform.architecture) || result.has(platform.architecture) || !/^sha256:[a-f0-9]{64}$/u.test(digest)) throw new Error('Unexpected or duplicate Docker platform or digest');
    result.set(platform.architecture, digest);
  }
  if (result.size !== 2 || new Set(result.values()).size !== 2) throw new Error('Expected distinct Linux amd64 and arm64 images');
  return result;
}

function publish() {
  const { tags } = JSON.parse(metadata);
  const prefix = image + ':';
  if (!Array.isArray(tags) || !tags.length || tags.some(tag => typeof tag !== 'string' || !tag.startsWith(prefix) || !/^[-\w.]{1,128}$/u.test(tag.slice(prefix.length)) || /^[.-]/u.test(tag.slice(prefix.length)))) throw new Error('Missing or invalid Docker tags for this image');
  const files = readdirSync(directory, { withFileTypes: true });
  if (files.length !== 2 || files.some(file => !file.isFile() || !/^[a-f0-9]{64}$/u.test(file.name))) throw new Error('Expected two regular digest files');
  const sources = files.map(file => image + '@sha256:' + file.name).sort();
  const args = [...tools, 'create', ...tags.flatMap(tag => ['-t', tag]), ...sources];
  if (dryRun === 'true') {
    console.log('docker', ...args);
    return;
  }
  const expected = platforms(
    sources.map(ref => {
      const entries = images(ref);
      if (entries.length !== 1) throw new Error('Expected one image per matrix job');
      return entries[0];
    })
  );
  execFileSync('docker', args, { stdio: 'inherit' });
  for (const tag of tags) {
    const actual = platforms(images(tag));
    for (const [arch, digest] of expected) if (actual.get(arch) !== digest) throw new Error('Docker published digest mismatch for ' + tag + ' ' + arch);
  }
}

try {
  publish();
} catch (error) {
  console.error('::error::' + (error instanceof SyntaxError ? 'Invalid Docker metadata or manifest JSON' : error.message.split('\n')[0]));
  process.exitCode = 1;
}
