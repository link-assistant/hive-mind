#!/usr/bin/env node
import process from 'node:process';
import console from 'node:console';
import { Buffer } from 'node:buffer';
// Read-only inspection. Never invoke, back up or change an agent installation.
import { access, open, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, resolve } from 'node:path';

async function locate(command) {
  let denied;
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    const file = resolve(directory, command);
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return file;
    } catch (error) {
      if (error.code === 'EACCES') denied = error;
      else if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  if (denied) throw denied;
  return null;
}

async function runtime(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Expected a regular Claude executable');
    const header = Buffer.alloc(256);
    const { bytesRead } = await handle.read(header);
    const signature = header.subarray(0, 4).toString('hex');
    if (['7f454c46', 'cffaedfe', 'feedfacf', 'cafebabe'].includes(signature) || signature.startsWith('4d5a')) return 'Native executable';
    const line = header.toString('utf8', 0, bytesRead).split('\n', 1)[0];
    if (/^#!.*[ /]bun(?:\s|$)/u.test(line)) return 'Bun';
    if (/^#!.*[ /]node(?:\s|$)/u.test(line)) return 'Node.js';
    return 'Unknown';
  } finally {
    await handle.close();
  }
}

async function status() {
  const file = await locate('claude');
  if (!file) throw new Error('Claude CLI not found in PATH');
  console.log('Claude CLI location: ' + file);
  console.log('Current runtime: ' + (await runtime(file)));
  for (const command of ['bun', 'node']) console.log(command + ((await locate(command)) ? ' is available' : ' not found in PATH'));
}

const args = process.argv.slice(2);
try {
  if (!args.length || (args.length === 1 && ['-h', '--help'].includes(args[0]))) console.log('Usage: ./claude-runtime.mjs --status');
  else if (args.length === 1 && args[0] === '--status') await status();
  else throw new Error('Only --status is supported. Install an unmodified upstream Claude CLI to change runtimes.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
