#!/usr/bin/env node
/**
 * RuleTester tests for hive/no-sync-in-bot-process: synchronous calls in
 * modules loaded by the bot process, including indirect references.
 *
 * @hive-mind-test-suite default
 * @see https://github.com/link-assistant/hive-mind/issues/3206
 */

import { join } from 'node:path';
import { describe, it } from 'node:test';
import { RuleTester } from 'eslint';
import noSyncInBotProcess from '../eslint-rules/no-sync-in-bot-process.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: 'module' } });
const filename = join(process.cwd(), 'src/example.lib.mjs');

const invalid = [
  "require.bind(null)('deasync')",
  'process.getBuiltinModule(dynamic)',
  "process.getBuiltinModule(flag ? 'sqlite' : 'fs')",
  "require.call(null, 'node:sqlite')",
  "const load = require.bind(null); load('deasync')",
  "Reflect.apply(require, null, ['sync-fetch'])",
  "process.getBuiltinModule('node:sqlite')",
  "const builtin=process.getBuiltinModule; builtin('sqlite')",
  "const { getBuiltinModule: builtin } = process; builtin('node:sqlite')",
  'while (true) { switch(job) { case 1: break; } }',
  'for (;;) { for (const msg of messages) { if (msg) break; } }',
  "import {createRequire as make} from 'node:module';const load=make(import.meta.url);load('node:sqlite')",
  "const load=require; load('better-sqlite3')",
  "module.require('deasync')",
  'while(true){register(async()=>{await fn()})}',
  "for(;;){log('break')}",
  "fs.readFileSync('a')",
  "async function wrap(){return fs['read'+'FileSync']('x')}",
  "const key = 'spawnSync'; const run = child[key]; run('git')",
  "import {execSync as shell} from 'node:child_process'; export const run=async()=>shell('git')",
  "const {readFileSync: read} = require('fs'); read('x')",
  "const {readFileSync: read} = await import('node:fs'); read('x')",
  "export {statSync as size} from 'node:fs'",
  "import * as sqlite from 'node:sqlite'",
  "new DatabaseSync('file')",
  "require('better-sqlite3')",
  'const wait=Atomics.wait;wait(a,0,0)',
  'const a=Atomics;const {wait:pause}=a;pause(v,0,1)',
  "const lock=fs.flockSync;lock(fd,'ex')",
  'Bun.sleepSync(100)',
  'crypto.scryptSync(secret,salt,16)',
  'new WebAssembly.Module(bytes)',
  'while(Date.now()<deadline){}',
  'for(;;){work()}',
  'while(!ready){}',
  'for(let i=0;i<100000000;i++){f(i)}',
  'const busy=async()=>{while(performance.now()-start<100) work()}',
  'sessionStore.flushSync()',
];

ruleTester.run('no-sync-in-bot-process', noSyncInBotProcess, {
  valid: ["process.getBuiltinModule('fs').promises.readFile('file')", "await fs.promises.readFile('x')", "import {spawn} from 'node:child_process';spawn('git')", 'await Atomics.waitAsync(v,0,1).value', 'while(!ready){await delay(100)}', "process.once('exit',()=>logger.flushSync())", "const worker=new Worker(new URL('./worker.mjs',import.meta.url))", 'await WebAssembly.compile(bytes)', 'for (const job of jobs) await processJob(job)'],
  invalid: [...invalid.map(code => ({ filename, code, errors: [{ messageId: 'violation' }] })), { filename, code: 'fs.readFileSync(path); // hive-sync-ok: startup', errors: [{ messageId: 'violation' }, { messageId: 'suppression' }] }, { filename, code: '// eslint-disable-next-line rule-to-test/no-sync-in-bot-process\nawait read(path);', errors: 1, languageOptions: { ecmaVersion: 2022 } }],
});
