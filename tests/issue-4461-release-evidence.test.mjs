/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildNpmBadge, hasGeneratedFooter, extractChangelogSection, stripGeneratedFooter } from '../src/lib/github/automation/release/format-release-notes.mjs';

const sha = 'a'.repeat(40);
const release = { id: 11, tag_name: 'v1.2.3', name: '1.2.3', draft: false, body: '- Initial', url: 'https://api.github.com/repos/o/r/releases/11' };
function fixture(t, mode) {
  const cwd = mkdtempSync(join(tmpdir(), 'release-evidence-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = name => join(cwd, name);
  const save = (name, value) => writeFileSync(file(name), value, { mode: 0o700 });
  save('CHANGELOG.md', '## 1.2.3\n\n- Initial\n');
  save('release.json', JSON.stringify([release]));
  save('chart.tgz', 'chart');
  save('git', '#!/bin/sh\necho ' + sha + '\n');
  // github-retry-ok: writes a local executable fixture. No remote command is issued.
  save(
    'gh',
    `#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2), endpoint=args[1];
const mode=process.env.MODE;
const release=JSON.parse(fs.readFileSync('release.json'))[0];
const json=data=>console.log(JSON.stringify(data));
const exists=fs.existsSync('landed');
const fail=message=>{console.error('gh: '+message);process.exit(1)};
fs.appendFileSync('calls',JSON.stringify(args)+'\\n');
if(mode==='deny') fail('Forbidden (HTTP 403)');
if(args[0]==='release'){
 if(endpoint==='view' && mode==='inaccessible')fail('Forbidden (HTTP 403)');
 if(endpoint==='upload')fs.writeFileSync('landed','uploaded');
 process.exit(0);
}
if(endpoint==='repos/o/r')json({full_name:'o/r',permissions:{push:true}});
else if(args.includes('PATCH')||args.includes('POST')){
 const body=JSON.parse(fs.readFileSync(args[args.indexOf('--input')+1]==='-'?0:args[args.indexOf('--input')+1]));
 if(!['noop','create-noop'].includes(mode))fs.writeFileSync('landed',body.body);
 if(mode==='lost')fail('unexpected EOF');
 json({...release,body:body.body});
}
else if(endpoint.endsWith('/assets')) json([exists?[{name:'chart.tgz',state:'uploaded',size:5,digest:'sha256:'+require('node:crypto').createHash('sha256').update(mode==='corrupt'?'wrong':'chart').digest('hex')}]:[]]);
else if(endpoint.includes('/git/matching-refs/'))json([[{ref:'refs/tags/v1.2.3',object:{type:'commit',sha:'${sha}'}}]]);
else if(endpoint.includes('/commits/tags/v'))json({sha:mode==='moved'?'b'.repeat(40):'${sha}'});
else if(endpoint.includes('/tags?'))json([[{name:'v1.2.3'}]]);
else if(endpoint.includes('/pulls'))json(mode==='bad-page'?[{message:'denied'}]:[[{number:7,title:'fix'}],[{number:8,title:'fix'}]]);
else if(endpoint.includes('/releases/')){
 if(mode==='inaccessible')fail('Forbidden (HTTP 403)');
 if(!exists&&['lost','create-noop'].includes(mode))fail('Not Found (HTTP 404)');
 if(mode==='foreign')release.id++;
 if(mode==='stale')release.body='Changed elsewhere';
 if(exists && !['upload','corrupt'].includes(mode))release.body=fs.readFileSync('landed','utf8');
 json(release);
} else fail('Unexpected read');
`
  );
  const run = (script, ...args) => {
    const shell = script === 'upload-release-assets';
    return spawnSync(shell ? 'bash' : process.execPath, [resolve('scripts/' + script + (shell ? '.sh' : '.mjs')), ...args], { cwd, encoding: 'utf8', env: { PATH: cwd + ':' + process.env.PATH, HOME: cwd, MODE: mode, GITHUB_REPOSITORY: 'o/r', npm_config_offline: 'true' } });
  };
  const calls = () =>
    existsSync(file('calls'))
      ? readFileSync(file('calls'), 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line))
      : [];
  return { run, calls, file, save };
}
const version = ['--release-version', '1.2.3', '--repository', 'o/r'];
const format = ['--release-version', 'v1.2.3', '--repository', 'o/r', '--release-id', '11', '--commit-sha', sha];
test('denial cannot become a successful create or missing release formatting skip', t => {
  const { run } = fixture(t, 'deny');
  for (const [script, args] of [
    ['create-github-release', version],
    ['format-github-release', [...version, '--commit-sha', sha]],
  ]) {
    const r = run(script, ...args);
    assert.equal(r.status, 1, r.stdout);
    assert.doesNotMatch(r.stdout, /Created GitHub release|Formatted release notes/);
  }
});
test('lost create is reconciled once against the tagged checkout and stored body', t => {
  const { run, calls } = fixture(t, 'lost');
  const r = run('create-github-release', ...version);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls().filter(a => a.includes('POST')).length, 1);
  assert.ok(calls().some(a => a[1].endsWith('/commits/tags/v1.2.3')));
});
test('zero exit without stored release or updated notes fails verification', t => {
  for (const [mode, script, args] of [
    ['create-noop', 'create-github-release', version],
    ['moved', 'create-github-release', version],
    ['noop', 'format-release-notes', format],
    ['foreign', 'format-release-notes', format],
    ['bad-page', 'format-release-notes', format],
  ]) {
    const { run } = fixture(t, mode);
    const r = run(script, ...args);
    assert.equal(r.status, 1, mode + ' ' + r.stdout);
  }
});
test('formatting includes every page and re-reads the result', t => {
  const { run, file, calls } = fixture(t, 'format');
  const r = run('format-release-notes', ...format);
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(file('landed'), 'utf8'), /#7, #8/);
  assert.equal(calls().filter(args => args.includes('PATCH')).length, 1);
  assert.ok(calls().at(-1)[1].endsWith('/releases/11'));
});
test('stale release snapshots and occupied backup files prevent repair', t => {
  for (const mode of ['stale', 'backup']) {
    const { run, file, calls, save } = fixture(t, mode);
    if (mode === 'backup') save('v1.2.3.md', 'original');
    const r = run('repair-release-notes', '--repository', 'o/r', '--apply', '--releases-file', 'release.json', '--delay-ms', '0', '--backup-dir', '.');
    assert.equal(r.status, 1, r.stdout);
    assert.equal(
      calls().some(args => args.includes('PATCH')),
      false
    );
    if (mode === 'backup') assert.equal(readFileSync(file('v1.2.3.md'), 'utf8'), 'original');
  }
});
test('asset publication checks access before writes and verifies the uploaded digest', t => {
  for (const mode of ['inaccessible', 'corrupt', 'upload']) {
    const { run, calls } = fixture(t, mode);
    const r = run('upload-release-assets', 'v1.2.3', 'chart.tgz');
    assert.equal(r.status, mode === 'upload' ? 0 : 1, r.stdout + r.stderr);
    if (mode === 'inaccessible')
      assert.equal(
        calls().some(a => a.includes('create') || a.includes('upload')),
        false
      );
    else assert.equal(calls().filter(a => a.includes('upload')).length, 1);
  }
});
test('a badge inside a change is preserved and CRLF headings are recognized', () => {
  const body = '- See ' + buildNpmBadge('1.2.2') + ' in the description.';
  assert.equal(hasGeneratedFooter(body), false);
  assert.equal(stripGeneratedFooter(body), body);
  assert.equal(extractChangelogSection('## 1.2.3\r\n\r\n' + body + '\r\n', '1.2.3'), body);
});

test('already published release and matching assets avoid duplicate writes', t => {
  const { run, calls } = fixture(t, 'upload');
  assert.equal(run('create-github-release', ...version).status, 0);
  assert.equal(
    calls().some(a => a.includes('POST')),
    false
  );
  for (let n = 0; n < 2; n++) assert.equal(run('upload-release-assets', 'v1.2.3', 'chart.tgz').status, 0);
  assert.equal(calls().filter(a => a.includes('upload')).length, 1);
});
test('an explicit repair saves the original and verifies the replacement', t => {
  const { run, calls, file, save } = fixture(t, 'backup');
  save('CHANGELOG.md', '## 1.2.3\n\n- Repaired\n');
  const r = run('repair-release-notes', '--repository', 'o/r', '--apply', '--releases-file', 'release.json', '--delay-ms', '0', '--backup-dir', '.');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(file('v1.2.3.md'), 'utf8'), release.body);
  assert.match(readFileSync(file('landed'), 'utf8'), /Repaired/);
  assert.ok(calls().at(-1)[1].endsWith('/releases/11'));
});
