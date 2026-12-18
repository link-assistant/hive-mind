// @hive-mind-test-suite default,pr-essential
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const fixture = t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-inventory-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q', '-b', 'main');
  const write = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const run = name => spawnSync('bash', [fileURLToPath(new URL('../scripts/check-' + name + '.sh', import.meta.url))], { cwd, encoding: 'utf8' });
  return { cwd, write, git, run };
};

test('syntax gate rejects empty inventories and nested errors, ignoring untracked output', t => {
  const { write, git, run } = fixture(t);
  assert.notEqual(run('mjs-syntax').status, 0);
  write('scripts/nested/task.cjs', 'const =');
  git('add', '.');
  assert.notEqual(run('mjs-syntax').status, 0);
  write('scripts/nested/task.cjs', 'module.exports = {};');
  write('generated.mjs', 'const =');
  assert.equal(run('mjs-syntax').status, 0);
});

test('size gate checks every workflow, counts an unterminated last line and ignores generated files', t => {
  const { cwd, write, git, run } = fixture(t);
  write('.github/workflows/release.yml', 'name: release\n');
  write('index.mjs', 'export {};\n');
  const workflow = '.github/workflows/other.yaml';
  write(workflow, '# line\n'.repeat(1500) + '# last');
  git('add', '.');
  const over = run('file-line-limits');
  assert.equal(over.status, 1);
  assert.match(over.stdout, /other.yaml.*1501/);
  write(workflow, '# line\n'.repeat(1500));
  write('untracked.mjs', '// line\n'.repeat(1501));
  const exact = run('file-line-limits');
  assert.equal(exact.status, 0, exact.stderr);
  assert.match(exact.stdout, /::warning.*other.yaml.*1500/);
  rmSync(join(cwd, '.github/workflows/release.yml'));
  assert.notEqual(run('file-line-limits').status, 0);
});
