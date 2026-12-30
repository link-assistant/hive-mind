/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readdir, rm, symlink, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const execute = promisify(execFile);
const packageName = '@link-assistant/hive-mind';
async function releaseFixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'hive-release-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = path => join(cwd, path);
  await mkdir(file('.changeset'));
  await writeFile(file('package.json'), JSON.stringify({ name: packageName, version: '1.2.3' }));
  await writeFile(file('CHANGELOG.md'), '# Changelog\n');
  await symlink(process.execPath, file('node'));
  await writeFile(file('npx'), '#!/bin/sh\nexit "$FORMAT_EXIT"\n', { mode: 0o700 });
  await writeFile(
    file('npm'),
    `#!${process.execPath}
const fs=require('node:fs');
const write=(path,obj)=>fs.writeFileSync(path,JSON.stringify(obj));
const pkg=JSON.parse(fs.readFileSync('package.json'));
if(process.argv[2]==='version'){
  if(process.env.MODE==='fail')process.exit(42);
  if(process.env.MODE!=='noop')write('package.json',{...pkg,version:'1.2.4'});
} else if(process.argv[2]==='install'){
  if(process.env.MODE==='install-failure')process.exit(43);
  if(process.env.MODE!=='missing-lock')write('package-lock.json',{version:pkg.version,packages:{'':pkg}});
} else process.exit(44);
`,
    { mode: 0o700 }
  );
  const run = (script, env = {}) => execute(process.execPath, [resolve('scripts', script + '.mjs'), '--bump-type', 'patch', '--description', 'Release test'], { cwd, env: { HOME: cwd, PATH: cwd, FORMAT_EXIT: '0', ...env } });
  return { run, file };
}

test('manual changesets must survive formatting before success is announced', async t => {
  const { run, file } = await releaseFixture(t);
  await assert.rejects(run('create-manual-changeset', { FORMAT_EXIT: '7' }), e => e.code === 1 && !e.stdout.includes('formatted successfully'));
  assert.deepEqual(await readdir(file('.changeset')), []);
  assert.match((await run('create-manual-changeset')).stdout, /formatted successfully/u);
});

for (const mode of ['fail', 'noop', 'install-failure', 'missing-lock', 'success']) {
  test('instant release verifies npm version and lockfile for ' + mode, async t => {
    const { run, file } = await releaseFixture(t);
    const pending = run('instant-version-bump', { MODE: mode });
    if (mode === 'success') assert.match((await pending).stdout, /1\.2\.3 -> 1\.2\.4/u);
    else await assert.rejects(pending, e => e.code === 1 && !e.stdout.includes('bump complete'));
    const changelog = await readFile(file('CHANGELOG.md'), 'utf8');
    if (mode !== 'success') assert.equal(changelog, '# Changelog\n');
    if (mode === 'success') assert.match(changelog, /## 1\.2\.4/u);
  });
}
