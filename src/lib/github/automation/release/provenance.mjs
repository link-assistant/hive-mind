import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fetchWithRetry, fetchJsonWithRetry } from '../../../network/retry.mjs';
import { PACKAGE_NAME, extractChangelogSection } from './format-release-notes.mjs';

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
}

// Read the immutable version commit, even when a later checkout runs repair.
// No fallback to today's branch tip or working tree.
export async function publishedSource(version, { expected, fetchImpl, read = git } = {}) {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(version)) throw new Error('Invalid package version');
  const registry = 'https://registry.npmjs.org/';
  const { data, response } = await fetchJsonWithRetry(registry + PACKAGE_NAME.replaceAll('/', '%2f') + '/' + version, { redirect: 'error' }, { fetchImpl });
  if (!response.ok) throw new Error('npm metadata unavailable (HTTP ' + response.status + ')');
  const head = data?.gitHead;
  if (data?.name !== PACKAGE_NAME || data.version !== version || !/^[a-f0-9]{40}$/u.test(head) || (expected && head !== expected)) throw new Error('npm package identity or gitHead mismatch');
  read('merge-base', '--is-ancestor', head, 'HEAD');
  const pkg = JSON.parse(read('show', head + ':package.json'));
  if (pkg.name !== PACKAGE_NAME || pkg.version !== version) throw new Error('npm version differs from Git source');
  const changelog = read('show', head + ':CHANGELOG.md');
  if (!extractChangelogSection(changelog, version)) throw new Error('Version commit has no matching changelog section');
  const tarball = registry + PACKAGE_NAME + '/-/hive-mind-' + version + '.tgz';
  if (data.dist?.tarball !== tarball || !/^sha512-[\w+/]{86}==$/u.test(data.dist.integrity)) throw new Error('Missing npm archive identity');
  const integrity = await fetchWithRetry(
    tarball,
    { redirect: 'error' },
    {
      fetchImpl,
      read: async reply => {
        if (!reply.ok) throw new Error('npm archive unavailable (HTTP ' + reply.status + ')');
        const hash = createHash('sha512');
        for await (const chunk of reply.body) hash.update(chunk);
        return 'sha512-' + hash.digest('base64');
      },
    }
  );
  if (integrity !== data.dist.integrity) throw new Error('npm package integrity mismatch');
  console.log('Verified npm archive ' + PACKAGE_NAME + '@' + version + ' ' + head + ' ' + integrity);
  return { head, changelog };
}
