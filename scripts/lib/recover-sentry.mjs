import { fetchWithRetry } from '../../src/lib/network/retry.mjs';

const project = 'https://sentry.io/api/0/projects/deepassistant/hive-mind/';

// The bundle endpoints also back Sentry's project UI. A missing permission,
// incomplete page or incompatible schema must stop repair before another upload.
export async function recoverSentry({ paths: expected, version, head, token, fetchImpl, sentry }) {
  if (!token || !/^\d+\.\d+\.\d+$/u.test(version) || !/^[a-f0-9]{40}$/u.test(head)) throw new Error('Missing Sentry recovery identity');
  if (!['src', 'tests'].every(dir => expected?.some(path => path.startsWith('~/' + dir + '/')))) throw new Error('Missing Sentry checkout inventory');
  const get = (url, allowMissing = false) =>
    fetchWithRetry(
      url,
      { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
      {
        fetchImpl,
        read: async response => {
          if (allowMissing && response.status === 404) return null;
          if (response.status !== 200) throw new Error('Cannot inspect Sentry release artifacts (HTTP ' + response.status + ')');
          const data = await response.json();
          if (!data || data.error || data.detail) throw new Error('Invalid Sentry readback');
          return { data, links: response.headers.get('link') };
        },
      }
    );
  const pages = async (path, select) => {
    let url = project + path;
    const rows = [];
    for (let count = 0; count < 100; count++) {
      const { data, links } = await get(url);
      const values = select(data);
      const next = links?.split(',').find(link => link.includes('rel="next"'));
      if (!Array.isArray(values) || !next) throw new Error('Incomplete Sentry inventory');
      rows.push(...values);
      if (next.includes('results="false"')) return rows;
      url = /<([^>]+)>/u.exec(next)?.[1];
      if (!next.includes('results="true"') || !url?.startsWith(project) || new URL(url).pathname !== new URL(project + path).pathname) throw new Error('Invalid Sentry page');
    }
    throw new Error('Sentry inventory exceeds recovery limit');
  };
  const directories = async () => {
    const bundles = await pages('files/artifact-bundles/?query=' + version, data => data);
    const found = new Set();
    for (const { bundleId, associations, fileCount } of bundles) {
      if (!/^[a-f0-9-]{32,36}$/u.test(bundleId) || !associations?.some(row => row.release === version && !row.dist)) throw new Error('Unverified Sentry bundle identity');
      const files = await pages('artifact-bundles/' + bundleId + '/files/', data => data.bundleId === bundleId && data.files);
      const paths = new Set(files.map(file => file.filePath));
      const dirs = new Set(files.map(file => /^~\/(src|tests)\/.+/u.exec(file.filePath)?.[1]));
      const [dir] = dirs;
      if (!dir || dirs.size !== 1 || found.has(dir) || !files.length || paths.size !== files.length || files.length !== fileCount) throw new Error('Ambiguous Sentry bundle contents');
      const required = expected.filter(path => path.startsWith('~/' + dir + '/'));
      if (required.length !== paths.size || required.some(path => !paths.has(path))) throw new Error('Sentry bundle differs from release checkout');
      found.add(dir);
      console.log('Verified Sentry bundle', dir, bundleId, fileCount);
    }
    return found;
  };
  const release = async () => {
    const reply = await get(project + 'releases/' + version + '/', true);
    if (!reply) return null;
    const row = reply.data;
    if (row.version !== version || !Object.hasOwn(row, 'dateReleased') || (row.dateReleased !== null && !Number.isFinite(Date.parse(row.dateReleased)))) throw new Error('Invalid Sentry release');
    return row;
  };
  const target = ['--org', 'deepassistant', '--project', 'hive-mind'];
  let found = await directories();
  let state = await release();
  if (state?.lastCommit && state.lastCommit.id !== head) throw new Error('Sentry commit mismatch');
  if (!state) {
    if (found.size) throw new Error('Missing Sentry release with existing bundles');
    await sentry('releases', 'new', version, ...target);
    state = await release();
    if (!state) throw new Error('Sentry release creation unconfirmed');
  }
  for (const dir of ['src', 'tests']) {
    if (found.has(dir)) continue;
    await sentry('sourcemaps', 'upload', './' + dir, '--release', version, ...target, '--ext', 'js', '--ext', 'mjs', '--ext', 'map', '--no-sourcemap-reference', '--url-prefix', '~/' + dir, '--wait');
    found = await directories();
    if (!found.has(dir)) throw new Error('Sentry upload unconfirmed for ' + dir);
  }
  if (found.size !== 2) throw new Error('Missing Sentry bundle');
  if (!state.dateReleased) {
    await sentry('releases', 'finalize', version, ...target);
    state = await release();
    if (!state?.dateReleased) throw new Error('Sentry finalization unconfirmed');
  }
  if (!state.lastCommit) {
    await sentry('releases', 'set-commits', version, '--commit', 'link-assistant/hive-mind@' + head, ...target);
    state = await release();
  }
  if (state?.lastCommit?.id !== head) throw new Error('Sentry commit mismatch');
}
