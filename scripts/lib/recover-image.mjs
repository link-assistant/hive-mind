import { probeAnonymousPull } from './registry-probe.mjs';
import { runStrict } from '../../src/lib/ci/run-command.mjs';

const platforms = ['amd64', 'arm64'];
const digestPattern = /^sha256:[a-f0-9]{64}$/u;

// Keep one durable tag per architecture so a fresh runner can recover a
// successful push even if the job died before uploading Actions artifacts.
export async function recoverImage({ image, arch, version, head, probe = probeAnonymousPull, run = runStrict }) {
  if (!['konard/hive-mind', 'konard/hive-mind-dind'].includes(image) || ![...platforms, 'index'].includes(arch) || !/^\d+\.\d+\.\d+$/u.test(version) || !/^[a-f0-9]{40}$/u.test(head)) throw new Error('Invalid image recovery target');
  const tag = image + ':' + version;
  const read = async reference => {
    const result = await probe({ reference, evidence: true });
    if (result.state === 'missing') return null;
    if (result.state !== 'published' || !digestPattern.test(result.digest) || result.document?.schemaVersion !== 2) throw new Error('Registry identity unverified for ' + reference);
    return result;
  };
  const config = async (platform, digest) => {
    if (!digestPattern.test(digest)) throw new Error('Invalid image digest');
    const result = await run('docker', ['buildx', 'imagetools', 'inspect', '--format', '{{json .Image}}', image + '@' + digest], { stream: false });
    const data = JSON.parse(result.stdout);
    const labels = data?.config?.Labels;
    if (data?.os !== 'linux' || data.architecture !== platform || labels?.['org.opencontainers.image.version'] !== version || labels?.['org.opencontainers.image.revision'] !== head) throw new Error('Image platform or source mismatch for ' + tag);
    console.log('Verified', tag, platform, digest);
    return digest;
  };
  const verifyIndex = async (index, expected) => {
    const rows = index?.document.manifests;
    if (!Array.isArray(rows) || rows.length !== platforms.length || new Set(rows.map(row => row.digest)).size !== platforms.length) throw new Error('Missing or conflicting image index for ' + tag);
    for (const platform of platforms) {
      const entry = rows.find(row => row.platform?.os === 'linux' && row.platform.architecture === platform);
      if (!entry || (expected && entry.digest !== expected[platform])) throw new Error('Index platform digest mismatch for ' + tag);
      await config(platform, entry.digest);
    }
    console.log('Verified index', tag, index.digest);
  };
  const existing = await read(tag);
  if (existing) return verifyIndex(existing);
  const platformDigest = async platform => {
    const result = await read(tag + '-' + platform);
    if (!result) return null;
    if (!Array.isArray(result.document.layers) || !result.document.layers.length) throw new Error('Expected a single platform manifest');
    return config(platform, result.digest);
  };
  if (arch !== 'index') {
    if (await platformDigest(arch)) return;
    const file = image.endsWith('-dind') ? 'Dockerfile.dind' : 'Dockerfile';
    await run('docker', ['buildx', 'build', '--push', '--provenance=false', '--platform', 'linux/' + arch, '--file', 'release-source/' + file, '--label', 'org.opencontainers.image.version=' + version, '--label', 'org.opencontainers.image.revision=' + head, '--build-arg', 'HIVE_MIND_VERSION=' + version, '--build-arg', 'HIVE_MIND_AGENTIC_CLI_REFRESH=' + head, '--tag', tag + '-' + arch, 'release-source']);
    if (!(await platformDigest(arch))) throw new Error('Missing platform after push');
    return;
  }
  const expected = {};
  for (const platform of platforms) {
    expected[platform] = await platformDigest(platform);
    if (!expected[platform]) throw new Error('Missing platform before index creation');
  }
  const current = await read(tag);
  if (!current) await run('docker', ['buildx', 'imagetools', 'create', '--tag', tag, ...platforms.map(platform => image + '@' + expected[platform])]);
  await verifyIndex(current ?? (await read(tag)), expected);
}
