/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('image and bot-state builds repair the published yanked Serde locks', () => {
  for (const file of ['Dockerfile', 'Dockerfile.dind', 'coolify/Dockerfile']) {
    const builder = read(file).split(' AS link-cli-builder\n')[1].split('\nFROM ')[0];
    assert.match(builder, /apt-get install .*curl/);
    assert.match(builder, /COPY scripts\/install-image-crate.sh \/tmp\/install-image-crate.sh/);
    assert.ok(builder.includes('RUN sh /tmp/install-image-crate.sh link-cli "${LINK_CLI_VERSION}"'));
  }
  assert.ok(read('scripts/check-bot-state-with-link-cli.sh').includes('sh scripts/install-image-crate.sh link-cli "$version"'));
  assert.doesNotMatch(read('experiments/issue-3785/native-codex/transaction-dependencies/Cargo.lock'), /name = "serde(?:_core|_derive)?"\nversion = "1\.0\.229"/);
  execFileSync('sh', [new URL('../experiments/issue-4238/probe-formal-ai-image-lock.sh', import.meta.url).pathname]);
});
