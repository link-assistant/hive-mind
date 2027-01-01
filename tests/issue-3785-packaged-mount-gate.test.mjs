/** @hive-mind-test-suite default */
import { verify } from '../experiments/issue-4468-bridge.mjs';
import { installedHiveSource } from '../scripts/lib/mounted-native-runtime.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);

test('bridge gate exercises the real manager on loopback through an outage and restart', { timeout: 45000 }, async () => {
  const manager = fileURLToPath(new URL('../src/hive-manager/cli.sh', import.meta.url));
  await verify({ address: '127.0.0.1', peer: '127.0.0.1', root: { command: ['bash'], manager } });
});

for (const [selection, failed, verbose] of [
  ['all', false],
  ['standard', false],
  ['standard', false, true],
  ['dind', false],
  ['dind', true],
]) {
  test(`the ${selection} image gate ${failed ? 'preserves synthetic diagnostics before failed-container cleanup' : 'exercises the installed search executable'}${verbose ? ' with verbose diagnostics' : ''}`, { timeout: 10000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-image-search-gate-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const calls = path.join(root, 'calls.jsonl');
    const state = path.join(root, 'fixture');
    await fs.writeFile(
      path.join(root, 'bash'),
      `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(calls)},JSON.stringify(['bash', ...process.argv.slice(2)])+'\\n');
`,
      { mode: 0o700 }
    );
    await fs.writeFile(
      path.join(root, 'docker'),
      `#!${process.execPath}
const fs=require('node:fs');
const path=require('node:path');
const args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
if(args[0]==='run'){
  const mount=args.find(arg=>arg.startsWith('type=bind,source=')&&arg.endsWith('target=/mount-fixture'));
  fs.writeFileSync(${JSON.stringify(state)},mount.split(',')[1].slice(7));
}else if(args[0]==='inspect' && args[2]==='{{.Id}}'){
  console.log('a'.repeat(64));
}else if(args[0]==='exec'&&args[2]==='docker'&&args[3]==='--version'){
  console.log('Docker version 29.10.2, build 57d3ebd');
}else if(args[0]==='exec'&&args.at(-1)==='{{.ServerVersion}}'){
  console.log('29.10.2');
}else if(args[0]==='cp'){
  fs.writeFileSync(args[2],args[1].endsWith('/hive-tool-data-gate-private.log')?'synthetic failure diagnostic':'synthetic image search executable',{mode:0o755});
}else if(args[0]==='exec'&&args.at(-1).includes('/verify-mounted-tool-data.mjs')&&${JSON.stringify(failed)}){
  process.exitCode=43;
}else if(args[0]==='exec'&&args.at(-1).includes('/verify-mounted-task-backing.mjs')){
  const fixture=fs.readFileSync(${JSON.stringify(state)},'utf8');
  for(const directory of ['sessions','archived_sessions','thread-writer-locks','rollout-migrations'])for(const index of [0,1])fs.writeFileSync(path.join(fixture,'home/.codex',directory,'task-'+index),'persisted');
}else if(args[0]==='image'&&args[1]==='save'){
  fs.writeFileSync(args[args.indexOf('-o')+1],'synthetic image archive');
}
`,
      { mode: 0o700 }
    );
    // The synthetic Docker client needs only the socket group. Never open
    // the runner's daemon or require one for command construction tests.
    const stub = path.join(root, 'socket.mjs');
    await fs.writeFile(
      stub,
      `import fs from 'node:fs/promises';
const stat=fs.stat;
fs.stat=(file,...args)=>stat(file==='/var/run/docker.sock'?import.meta.filename:file,...args);
`
    );
    const args = ['--import', stub, fileURLToPath(new URL('../scripts/docker-pr-verify-mount-backing.mjs', import.meta.url))];
    if (selection !== 'all') args.push(selection);
    const pending = execute(process.execPath, args, { env: { PATH: root, TMPDIR: root, RUNNER_TEMP: root, HIVE_MIND_CI_VERBOSE: String(Boolean(verbose)) }, maxBuffer: 64 * 1024 });
    if (failed) await assert.rejects(pending);
    else await pending;
    const commands = (await fs.readFile(calls, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const copies = commands.filter(args => args[0] === 'cp');
    const expectedImages = selection === 'all' ? ['konard/hive-mind:test', 'konard/hive-mind-dind:test'] : [selection === 'standard' ? 'konard/hive-mind:test' : 'konard/hive-mind-dind:test'];
    assert.deepEqual(
      commands.filter(args => args[0] === 'bash'),
      [...(selection === 'dind' ? [] : [['bash', 'experiments/issue-4311-local-deploy.sh', 'konard/hive-mind:test']]), ...expectedImages.map(() => ['bash', 'scripts/verify-controller-handover.sh', '--daemon', 'a'.repeat(64)])]
    );
    const launches = commands.filter(args => args[0] === 'run');
    assert.deepEqual(
      launches.map(args => args.at(-3)),
      expectedImages
    );
    for (const launch of launches) {
      assert.ok(launch.includes('HIVE_HANDOVER_IMAGE=node:24-bookworm-slim'));
      assert.ok(launch.some(arg => arg.endsWith('target=/probe.mjs,readonly')));
      const daemon = launch.includes('--privileged');
      assert.equal(launch.includes('HIVE_HANDOVER_PARENT=/tmp'), daemon);
    }
    assert.equal(commands.filter(args => args[0] === 'image' && args[1] === 'save').length, selection === 'standard' ? 0 : 3);
    if (failed) {
      const diagnostic = copies.find(args => args[1].endsWith('/hive-tool-data-gate-private.log'));
      assert.ok(diagnostic, 'copy the bounded synthetic log out of the failing container');
      assert.equal(await fs.readFile(diagnostic[2], 'utf8'), 'synthetic failure diagnostic');
      assert.equal((await fs.stat(diagnostic[2])).mode & 0o777, 0o600);
      const name = diagnostic[1].split(':')[0];
      assert.ok(commands.findIndex(args => args[0] === 'rm' && args.at(-1) === name) > commands.indexOf(diagnostic), 'preserve the diagnostic before container removal');
      return;
    }
    const lifecycle = commands.filter(args => args[0] === 'exec' && args.at(-1).includes('/verify-capability-lifecycle.mjs'));
    assert.equal(lifecycle.length, expectedImages.length);
    for (const args of lifecycle) assert.ok(args.includes('HIVE_MIND_DOCKER_ISOLATION_IMAGE=node:24-alpine'));
    assert.equal(copies.length, expectedImages.length, 'each selected image must supply its own installed search executable');
    const gates = commands.filter(args => args[0] === 'exec' && args.at(-1).includes('/verify-mounted-tool-data.mjs'));
    assert.equal(gates.length, expectedImages.length);
    for (const [index, args] of gates.entries()) {
      const name = args[args.indexOf('bash') - 1];
      assert.equal(copies[index][1], `${name}:/home/box/.local/bin/rg`);
      const home = args.find(arg => arg.startsWith('HIVE_MOUNT_TEST_EXPECTED_HOME=')).split('=')[1];
      assert.ok(args.includes(`HIVE_MOUNT_TEST_SEARCH_SOURCE=${path.join(path.dirname(home), 'rg')}`), 'the copied image executable must use the selected daemon namespace');
      assert.ok(commands.indexOf(copies[index]) < commands.indexOf(args), 'copy must precede task admission');
      assert.ok(commands.some(command => command[0] === 'rm' && command.at(-1) === name));
      const daemonProbe = script => commands.find(command => command[0] === 'exec' && command.includes(name) && command.at(-1).includes(script));
      assert.ok(commands.indexOf(daemonProbe('/verify-stock-codex.mjs')) > commands.indexOf(args));
      assert.ok(commands.indexOf(daemonProbe('/verify-mounted-claude-auth.mjs')) > commands.indexOf(args));
      assert.equal(daemonProbe('/verify-mounted-codex-auth.mjs'), undefined);
      const launch = commands.find(command => command[0] === 'run' && command.includes(name));
      const nested = expectedImages[index] === 'konard/hive-mind-dind:test';
      assert.equal(launch.includes('--privileged'), nested, 'only DinD starts a nested daemon');
      const historyNetwork = nested ? 'host' : `container:${name}`;
      const history = commands.filter(command => command[0] === 'exec' && command.includes(name) && command.at(-1).includes('/verify-mounted-claude-history.mjs'));
      assert.equal(history.length, 2, 'each daemon requires the actual native before and after history controls');
      assert.ok(history[0].at(-1).endsWith(' --expect-legacy-history-gap'));
      assert.ok(!history[1].at(-1).includes('--expect-legacy-history-gap'));
      for (const control of history) assert.ok(control.includes(`HIVE_MOUNT_TEST_NETWORK=${historyNetwork}`), 'native peers must reach the synthetic provider in the root namespace');
      assert.ok(launch.some(arg => arg.endsWith('target=/verify-mounted-claude-history.mjs,readonly')));
      const refresh = commands.filter(command => command[0] === 'exec' && command.includes(name) && command.at(-1).includes('/verify-mounted-claude-refresh.mjs'));
      assert.equal(refresh[0].includes('HIVE_MOUNT_TEST_DIAGNOSTICS=1'), Boolean(verbose));
      assert.equal(refresh.length, 1, 'each daemon requires the default-authority concurrent native refresh control');
      assert.ok(refresh[0].includes(`HIVE_MOUNT_TEST_NETWORK=${historyNetwork}`), 'refresh peers must reach the synthetic provider in the root namespace');
      assert.ok(launch.some(arg => arg.endsWith('target=/verify-mounted-claude-refresh.mjs,readonly')));
      assert.ok(
        launch.some(arg => arg.endsWith('target=/lib/mounted-native-runtime.mjs,readonly')),
        'the native probes require their exact runtime-copy helper inside each image'
      );
    }
  });
}

for (const failed of [false, true]) {
  test(`the image gate waits for both tasks and cleans them up after ${failed ? 'a peer failure' : 'success'}`, { timeout: 10000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-mount-gate-unit-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const home = path.join(root, 'home');
    for (const directory of ['sessions', 'archived_sessions', 'thread-writer-locks', 'rollout-migrations']) await fs.mkdir(path.join(home, '.codex', directory), { recursive: true });
    await fs.mkdir(path.join(root, 'bin'));
    const calls = path.join(root, 'calls.jsonl');
    await fs.writeFile(
      path.join(root, 'bin/docker'),
      `#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
if(args[0]==='run'){
  const mounts=args.filter(arg=>arg.startsWith('type=bind,source=')).map(arg=>Object.fromEntries(arg.split(',').map(item=>item.split('='))));
  if(mounts[0].target.startsWith('/__hive_mount_probe/')){
    console.log(JSON.stringify(mounts.map(mount=>{const s=fs.statSync(mount.source,{bigint:true});return s.dev+':'+s.ino+':'+(s.isDirectory()?'directory':'file');})));
  }else if(args.includes('--detach')){
    const legacy=mounts[0].source;
    fs.writeFileSync(legacy+'/ready','');
    fs.writeFileSync(legacy+'/observed','["canonical","rotated"]');
  }else{
    const index=args.at(-2);
    if(${JSON.stringify(failed)} && index==='0')process.exitCode=7;
    else setTimeout(()=>{
      // Run the same writer as the packaged image, using symlinks for the
      // synthetic binds so this also exercises WAL writes and the host merge.
      const cwd=fs.mkdtempSync(__dirname+'/probe-');
      for(const mount of mounts)fs.symlinkSync(mount.source,cwd+'/'+require('node:path').basename(mount.target),'dir');
      const probe=args.at(-3).replaceAll('/probe/','./');
      require('node:child_process').execFileSync(process.execPath,['-e',probe,index,args.at(-1)],{cwd});
    },100);
  }
}else if(args[0]==='image')console.log('sha256:'+'c'.repeat(64));
`,
      { mode: 0o700 }
    );
    const pending = execute(process.execPath, [fileURLToPath(new URL('../scripts/verify-mounted-task-backing.mjs', import.meta.url)), fileURLToPath(new URL('../src/cli/hive.mjs', import.meta.url))], { env: { PATH: path.join(root, 'bin'), HIVE_MOUNT_TEST_IMAGE: 'synthetic:1', HIVE_MOUNT_TEST_EXPECTED_HOME: home, HIVE_MOUNT_TEST_FIXTURE: root }, maxBuffer: 64 * 1024 });
    if (failed) await assert.rejects(pending);
    else assert.match((await pending).stdout, /Installed-package mount backing verified/u);
    assert.equal(await fs.readFile(path.join(home, '.codex/sessions/task-1'), 'utf8'), 'persisted', 'the peer completes before the script returns, including on failure');
    assert.equal(await fs.readFile(path.join(home, '.codex/rollout-migrations/task-1'), 'utf8'), 'persisted', 'the peer journal must reach canonical storage before cleanup');
    const commands = (await fs.readFile(calls, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const children = commands
      .filter(args => args[0] === 'run' && args.includes('--name'))
      .map(args => args[args.indexOf('--name') + 1])
      .filter(name => name.startsWith('hive-mount-contract-'));
    assert.equal(children.length, 2);
    for (const name of children) assert.ok(commands.some(args => args[0] === 'run' && args.includes(name) && args.includes('--label')));
    assert.ok(commands.some(args => args[0] === 'ps' && args.includes('--no-trunc')));
    assert.ok(!commands.some(args => args[0] === 'rm' && children.includes(args.at(-1))));
    await assert.rejects(fs.lstat(path.join(home, '.codex/auth.json')), { code: 'ENOENT' });
  });
}

test('installed launchers under src and src/cli find the same package libraries', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-launcher-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const relative of ['hive.mjs', 'cli/hive.mjs']) {
    const target = fileURLToPath(new URL('../src/' + relative, import.meta.url));
    const launcher = path.join(root, 'hive');
    await fs.symlink(target, launcher);
    const source = await installedHiveSource(launcher);
    assert.equal(source, fileURLToPath(new URL('../src', import.meta.url)));
    await fs.access(path.join(source, 'lib/docker/isolation/index.mjs'));
    await fs.unlink(launcher);
  }
});

test('handover requires a live, unchanged fixture and cleans up only an identified launch', { timeout: 10000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hive-handover-gate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const id = 'a'.repeat(64);
  const identity = id + ' 42 2026-12-30T12:34:56.123Z 0';
  await fs.writeFile(
    path.join(root, 'docker'),
    `#!/bin/sh
echo "$1" >> "$calls"
case "$1" in
run) echo "$launch" ;;
inspect) if [ -e "$calls.ran" ]; then echo "$after"; else echo "$before"; fi ;;
esac
`,
    { mode: 0o700 }
  );
  await fs.writeFile(path.join(root, 'node'), '#!/bin/sh\n: > "$calls.ran"\n', { mode: 0o700 });
  for (const [label, launch, before, after, expected] of [
    ['invalid-launch', 'other', identity, identity, 'run'],
    ['empty', id, '', '', 'run inspect rm'],
    ['different', id, identity.replace(id, 'b'.repeat(64)), identity, 'run inspect rm'],
    ['stopped', id, identity.replace(' 42 ', ' 0 '), identity, 'run inspect rm'],
    ['restarted', id, identity, identity.replace(' 42 ', ' 43 '), 'run inspect exec inspect rm'],
    ['stable', id, identity, identity, 'run inspect exec inspect rm'],
  ]) {
    const calls = path.join(root, label);
    const pending = execute('/bin/bash', ['scripts/verify-controller-handover.sh', 'image'], { env: { PATH: root, calls, launch, before, after } });
    if (label === 'stable') assert.match((await pending).stdout, /Unchanged root/u);
    else await assert.rejects(pending, undefined, label);
    assert.equal((await fs.readFile(calls, 'utf8')).trim().replaceAll('\n', ' '), expected, label);
  }
});
