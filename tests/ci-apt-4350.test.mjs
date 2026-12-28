// @hive-mind-test-suite default,pr-essential
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function install(t, env = {}, packages = []) {
  const bin = mkdtempSync(join(tmpdir(), 'ocr-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const stub = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body, { mode: 0o755 });
  stub('tesseract', 'printf "eng\\n%s\\n" "$SECOND_LANGUAGE"');
  stub('rm', 'echo cleanup');
  stub(
    'apt-get',
    `
    echo "$@"
    case "$*" in
      *Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources*Dir::Etc::sourceparts=-*) ;;
      *) echo 'CRAN Packages.gz File has unexpected size' >&2; exit 100 ;;
    esac
    case "$*" in
      *update*) exit "$UPDATE_STATUS" ;;
      *install*) exit "$INSTALL_STATUS" ;;
      *) exit 2 ;;
    esac
  `
  );
  return spawnSync('sh', ['scripts/install-image-formal-ai-ocr.sh', ...packages], { encoding: 'utf8', env: { UPDATE_STATUS: '0', INSTALL_STATUS: '0', PATH: bin + ':/usr/bin:/bin', ...env } });
}

test('OCR installs both languages without consulting the out-of-sync CRAN source', t => {
  const result = install(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /update .*--error-on=any/);
  assert.match(result.stdout, /install .*tesseract-ocr tesseract-ocr-eng tesseract-ocr-rus\ncleanup/);
});

test('OCR keeps a complete installation and propagates Ubuntu failures', t => {
  const complete = install(t, { SECOND_LANGUAGE: 'rus' });
  assert.equal(complete.status, 0);
  assert.equal(complete.stdout, '');
  const failed = install(t, { UPDATE_STATUS: '100' });
  assert.equal(failed.status, 100);
  assert.doesNotMatch(failed.stdout, /install|cleanup/);
  assert.equal(install(t, { INSTALL_STATUS: '42' }).status, 42);
});

test('worker images install tmux even when the OCR languages are already present', t => {
  for (const env of [{}, { SECOND_LANGUAGE: 'rus' }]) {
    const result = install(t, env, ['tmux']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /install .*--no-install-recommends tmux( |\n)/);
    assert.equal(result.stdout.includes('tesseract-ocr-eng'), !env.SECOND_LANGUAGE);
  }
});
