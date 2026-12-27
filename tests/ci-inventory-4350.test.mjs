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

test('workflow helpers load without contacting dependency CDNs', () => {
  const script = `
    globalThis.fetch = () => { throw new Error('offline'); };
    await import('./src/lib/github/automation/release/formal-ai-draft-evidence.mjs');
    await import('./src/lib/github/automation/actions.mjs');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

// A terminal status job only sees failures of jobs listed in its needs.
test('each pipeline status gate covers every other job', async () => {
  const { parse } = await import('yaml');
  const { readFileSync, readdirSync } = await import('node:fs');
  const directory = new URL('../.github/workflows/', import.meta.url);
  const gates = [];
  for (const file of readdirSync(directory).filter(name => /\.ya?ml$/u.test(name))) {
    const { jobs } = parse(readFileSync(new URL(file, directory), 'utf8'));
    const gate = jobs['pipeline-status'];
    if (!gate) continue;
    gates.push(file);
    assert.deepEqual(new Set([gate.needs].flat()), new Set(Object.keys(jobs).filter(name => name !== 'pipeline-status')), file);
  }
  for (const file of ['release.yml', 'links.yml', 'security.yml', 'workflows.yml']) assert.ok(gates.includes(file), file);
});
