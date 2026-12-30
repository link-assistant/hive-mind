import { mkdirSync, writeFileSync } from 'node:fs';
import { TextDecoder } from 'node:util';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readBoundedFile } from './lib/files.mjs';

function check(valid) {
  if (!valid) throw new Error('Invalid legacy configuration');
}
export function convertLegacyProfile(source) {
  check(!source.includes('\0') && !source.replaceAll('\r\n', '').includes('\r'));
  const data = new Map();
  let bot = '';
  const lines = source.replaceAll('\r\n', '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Z_]+):\s*(.*)$/.exec(line);
    check(match && !data.has(match[1]));
    const [, key, value] = match;
    data.set(key, value);
    if (key === 'HIVE_TELEGRAM_BOT_CONFIGURATION') {
      check(value === '"');
      const start = ++i;
      while (i < lines.length && lines[i].trim() !== '"') i++;
      check(i < lines.length);
      bot = lines.slice(start, i).join('\n') + '\n';
    }
  }
  const settings = new Map();
  let active;
  for (const line of bot.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^\s/.test(line)) {
      check(['ALLOWED_CHATS', 'HIVE_OVERRIDES', 'SOLVE_OVERRIDES'].includes(active));
      settings.get(active).push(line.trim());
      continue;
    }
    const match = /^TELEGRAM_(BOT_TOKEN|ALLOWED_CHATS|HIVE_OVERRIDES|SOLVE_OVERRIDES|BOT_VERBOSE):\s*(.*)$/.exec(line);
    check(match && !settings.has(match[1]));
    active = match[1];
    settings.set(active, match[2] ? [match[2]] : []);
  }
  check(/^\S+$/.test(settings.get('BOT_TOKEN')?.join('') ?? ''));
  const chats = settings.get('ALLOWED_CHATS');
  check(chats?.length && chats.every(chat => /^-?\d+$/.test(chat)));
  if (settings.has('BOT_VERBOSE')) check(['true', 'false'].includes(settings.get('BOT_VERBOSE').join('')));
  const env = [];
  const proxy = {};
  const profile = ['bot-config=telegram.lino', 'env-file=queue.env'];
  const files = {};
  for (const [key, value] of data) {
    switch (key) {
      case 'JUMP_PORT':
        check(/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535);
        continue;
      case 'JUMP_HOST':
      case 'JUMP_USER':
      case 'JUMP_PASS':
      case 'SERVER_IP':
      case 'SERVER_USER':
      case 'SERVER_PASS':
      case 'HIVE_TELEGRAM_BOT_CONFIGURATION':
        continue;
      case 'HIVE_MIND_AUTH_MODE':
      case 'HIVE_MIND_GH_AUTH':
      case 'HIVE_MIND_CLAUDE_AUTH':
      case 'HIVE_MIND_CLAUDE_JSON_AUTH':
      case 'HIVE_MIND_CODEX_AUTH':
      case 'HIVE_MIND_ANTIGRAVITY_AUTH':
        check(['host', 'separate'].includes(value) || (key !== 'HIVE_MIND_AUTH_MODE' && /^\/[^,"\r\n\0]+$/.test(value)));
        profile.push(key.slice('HIVE_MIND_'.length).toLowerCase().replaceAll('_', '-') + '=' + value);
        continue;
      case 'HIVE_MIND_RESOURCE_SCOPE':
        check(['auto', 'host', 'docker'].includes(value));
        break;
      case 'HIVE_MIND_DISK_USAGE_MODE':
        check(['full', 'isolated'].includes(value));
        break;
      case 'HIVE_MIND_DISK_STRATEGY':
        check(['enqueue', 'reject', 'dequeue-one-at-a-time'].includes(value));
        break;
      case 'HIVE_MIND_MIN_DISK_SPACE_MB':
      case 'HIVE_MIND_MIN_START_INTERVAL_MS':
      case 'HIVE_MIND_MIN_START_INTERVAL_FLOOR_MS':
        check(/^\d{1,10}$/.test(value) && Number(value) <= 2147483647);
        break;
      case 'HIVE_MIND_DISK_THRESHOLD':
        check(/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value));
        break;
      case 'DEPLOY_MTPROXY':
        check(['true', 'false'].includes(value));
        proxy.enabled = value === 'true';
        continue;
      case 'MTPROXY_ENGINE':
        check(['classic', 'mtg'].includes(value));
        proxy.engine = value;
        continue;
      case 'MTPROXY_SECRET':
        if (value) {
          check(/^(?:[a-f0-9]{32}|dd[a-f0-9]{32}|ee[a-f0-9]{32}(?:[a-f0-9]{2}){1,253})$/i.test(value));
          files['proxy.secret'] = value.toLowerCase() + '\n';
        }
        continue;
      case 'MTPROXY_FRONTING_HOST':
        check(/^[a-z0-9][a-z0-9.-]{0,252}$/i.test(value));
        proxy.frontingHost = value;
        continue;
      case 'MTPROXY_IMAGE':
      case 'MTPROXY_CLASSIC_IMAGE':
        check(/^[a-z0-9][a-z0-9.:_/-]*$/i.test(value));
        proxy[key === 'MTPROXY_IMAGE' ? 'mtgImage' : 'image'] = value;
        continue;
      case 'MTPROXY_WORKERS':
      case 'MTPROXY_PORT':
      case 'MTPROXY_MSS': {
        const name = key.slice(8).toLowerCase();
        check(/^\d+$/.test(value) && Number(value) >= (name === 'mss' ? 536 : 1) && Number(value) <= (name === 'workers' ? 6 : 65535));
        proxy[name] = Number(value);
        continue;
      }
      default:
        check(false);
    }
    env.push(key + '=' + value);
  }
  return { ...files, 'telegram.lino': bot, 'queue.env': env.join('\n') + '\n', 'proxy.json': JSON.stringify(proxy) + '\n', profile: profile.join('\n') + '\n' };
}
async function main() {
  const [input, dir, ...extra] = process.argv.slice(2);
  if (input === '--help') return console.log('import-lenv FILE NEW_DIRECTORY [--apply]');
  check(input && dir && (!extra.length || (extra.length === 1 && extra[0] === '--apply')));
  const files = convertLegacyProfile(new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedFile(input, 1024 * 1024, 'configuration', { noFollow: true })));
  if (extra.length) {
    if (files['proxy.secret']) check(process.getuid?.() === 0);
    mkdirSync(dir, { mode: 0o700 });
    for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), value, { flag: 'wx', mode: 0o600 });
  }
  console.log(extra.length ? 'Private profile created' : 'Validated. Use --apply to write private files.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error('Cannot import legacy profile. Check keys, values and destination.');
    process.exitCode = 1;
  });
