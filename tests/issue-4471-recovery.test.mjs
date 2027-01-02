/** @hive-mind-test-suite default,pr-essential */
import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverImage } from '../scripts/lib/recover-image.mjs';
import { recoverSentry } from '../scripts/lib/recover-sentry.mjs';
import { probeAnonymousPull } from '../scripts/lib/registry-probe.mjs';

const head = '2d8499940bd2ad0c64cee934f79ffe0fbd0c54c5';
const version = '2.67.0';
const digest = i => 'sha256:' + String(i).repeat(64);
const arches = ['amd64', 'arm64', 'index'];
const images = ['konard/hive-mind', 'konard/hive-mind-dind'];

test('Docker recovery requires an explicit missing manifest', async () => {
  for (const [body, state] of [
    ['', 'unknown'],
    ['{"errors":[{"code":"MANIFEST_UNKNOWN"}]}', 'missing'],
    ['{"errors":[{"code":"DENIED"}]}', 'unknown'],
  ]) {
    const fetchImpl = async url => (url.includes('/token?') ? globalThis.Response.json({ token: 'fixture' }) : new globalThis.Response(body, { status: 404 }));
    assert.equal((await probeAnonymousPull({ reference: images[0] + ':' + version, fetchImpl, evidence: true })).state, state);
  }
});

test('all six Docker writes survive restart before and after acceptance, and a second run only inspects', async () => {
  for (const after of [false, true])
    for (let boundary = 0; boundary < 6; boundary++) {
      const remote = new Map();
      let writes = 0;
      const probe = async ({ reference }) => remote.get(reference) ?? { state: 'missing' };
      const run = async (command, args) => {
        assert.equal(command, 'docker');
        if (args.includes('inspect')) {
          const architecture = arches.find((_, i) => args.at(-1).endsWith(digest(i + 1)));
          return { stdout: JSON.stringify({ os: 'linux', architecture, config: { Labels: { 'org.opencontainers.image.version': version, 'org.opencontainers.image.revision': head } } }) };
        }
        const ref = args[args.indexOf('--tag') + 1];
        assert.ok(!remote.has(ref));
        const fail = writes++ === boundary;
        if (fail && !after) throw new Error('reset');
        const index = args.includes('create');
        const manifests = arches.slice(0, 2).map((architecture, i) => ({ platform: { os: 'linux', architecture }, digest: digest(i + 1) }));
        const document = { schemaVersion: 2, ...(index ? { manifests } : { layers: [{}] }) };
        remote.set(ref, { state: 'published', digest: digest(index ? 3 : ref.endsWith('amd64') ? 1 : 2), document });
        if (fail) throw new Error('reset');
      };
      const resume = async () => {
        for (const image of images) for (const arch of arches) await recoverImage({ image, arch, version, head, probe, run });
      };
      await assert.rejects(resume(), /reset/);
      await resume();
      await resume();
      assert.equal(remote.size, 6);
      assert.equal(writes, after ? 6 : 7);
      remote.get(images[0] + ':' + version).document.manifests.pop();
      await assert.rejects(resume(), /index/);
    }
});

test('Sentry recovery verifies release, source and test bundles, finalization and commit across lost replies', async () => {
  for (const after of [false, true])
    for (let boundary = 0; boundary < 5; boundary++) {
      let state = null,
        writes = 0;
      const dirs = [];
      const headers = { Link: '<https://sentry.io/>; rel="next"; results="false"' };
      const fetchImpl = async url => {
        const bundles = dirs.map((_, i) => ({ bundleId: String(i).repeat(32), associations: [{ release: version }], fileCount: 1 }));
        if (url.includes('?query=')) return globalThis.Response.json(bundles, { headers });
        const bundle = bundles.findIndex(row => url.includes(row.bundleId));
        if (bundle !== -1) return globalThis.Response.json({ ...bundles[bundle], files: [{ filePath: '~/' + dirs[bundle] + '/file.mjs' }] }, { headers });
        return state ? globalThis.Response.json(state) : new globalThis.Response('', { status: 404 });
      };
      const sentry = async (group, action, target) => {
        const fail = writes++ === boundary;
        if (fail && !after) throw new Error('reset');
        if (action === 'new') state = { version, dateReleased: null };
        else if (action === 'upload') dirs.push(target.slice(2));
        else if (action === 'finalize') state.dateReleased = new Date().toISOString();
        else if (action === 'set-commits') state.lastCommit = { id: head };
        else assert.fail(group);
        if (fail) throw new Error('reset');
      };
      const paths = ['~/src/file.mjs', '~/tests/file.mjs'];
      const run = () => recoverSentry({ paths, head, version, token: 'fixture', fetchImpl, sentry });
      await assert.rejects(run(), /reset/);
      await run();
      await run();
      assert.equal(writes, after ? 5 : 6);
      assert.deepEqual(dirs, ['src', 'tests']);
      paths.push('~/src/missing.js');
      await assert.rejects(run(), /differs from release checkout/);
      paths.pop();
      state.lastCommit.id = 'wrong';
      await assert.rejects(run(), /commit mismatch/);
    }
});
