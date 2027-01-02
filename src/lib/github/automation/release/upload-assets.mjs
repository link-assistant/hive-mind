import { basename, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { gh, ghList } from '../actions.mjs';
import { readRelease, reconcileWrite, releaseDiagnostic, validateRelease } from './verification.mjs';

import { verifyTag } from './access.mjs';

async function identify(path) {
  const name = basename(path);
  if (!/^[\w.-]+$/.test(name)) throw new Error('Unsupported release asset name');
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  if (!size) throw new Error('Empty release asset');
  return { name, path: resolve(path), size, digest: 'sha256:' + hash.digest('hex') };
}

async function main() {
  const [tag, ...files] = process.argv.slice(2);
  const repository = process.env.GITHUB_REPOSITORY || JSON.parse(await gh(['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner;
  validateRelease(repository, tag);
  if (!files.length) throw new Error('Missing release assets');
  const requested = [];
  for (const file of files) requested.push(await identify(file));
  if (new Set(requested.map(asset => asset.name)).size !== requested.length) throw new Error('Duplicate release asset names');
  const read = () => readRelease(repository, tag);
  const current = await readRelease(repository, tag, undefined, { allowMissing: true });
  const repair = process.env.RELEASE_COMMIT;
  if (repair) {
    if (!current) throw new Error('Missing release during asset recovery');
    await verifyTag(repository, tag, repair);
  }
  const once = { maxAttempts: 1, transientMaxAttempts: 1 };
  const release = current ?? (await reconcileWrite(() => gh(['release', 'create', tag, '--repo', repository, '--title', tag, '--generate-notes'], once), read));
  const assets = async () => {
    const rows = await ghList('repos/' + repository + '/releases/' + release.id + '/assets');
    const byName = new Map(rows.map(asset => [asset.name, asset]));
    if (byName.size !== rows.length || rows.some(asset => typeof asset.name !== 'string' || !asset.name || asset.message || asset.errors || asset.error)) throw new Error('Invalid release asset list');
    return byName;
  };
  const confirmed = (listing, item) => {
    const asset = listing.get(item.name);
    return asset?.state === 'uploaded' && asset.size === item.size && asset.digest === item.digest;
  };
  const before = await assets();
  const pending = requested.filter(item => !confirmed(before, item));
  if (repair && pending.some(item => before.has(item.name))) throw new Error('Existing release asset differs from published chart');
  if (pending.length) {
    await reconcileWrite(
      () => gh(['release', 'upload', tag, '--repo', repository, ...(repair ? [] : ['--clobber']), ...pending.map(item => item.path)], once),
      async () => {
        if ((await read()).id !== release.id) throw new Error('Release changed during upload');
        const after = await assets();
        if (!requested.every(item => confirmed(after, item))) throw new Error('Release asset size, digest or state unverified. Inspect the release before retrying.');
      }
    );
  }
  console.log('Verified ' + requested.length + ' asset(s) on ' + tag);
}
main().catch(error => {
  console.error('Release asset publication failed:', releaseDiagnostic(error));
  process.exitCode = 1;
});
