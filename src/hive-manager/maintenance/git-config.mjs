import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { open, rename, unlink, realpath, stat, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { assertGhAuthenticatedInToolEnv } from '../../lib/github/auth/tool-env-gh-auth.mjs';

const run = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const max = 1024 * 1024;

// Inspect only a fixed per-user source. Never parse includes or print values,
// paths, auth output or the text Git can echo from a malformed file.
async function inspect(path, env) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o022 || info.nlink !== 1 || info.size > max) return { state: 'unsafe' };
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer);
    const bytes = buffer.subarray(0, bytesRead);
    if (bytesRead !== info.size) return { state: 'changed' };
    const hash = digest(bytes);
    try {
      // Read the exact descriptor's contents, even if a writer renames the file.
      const checked = run('git', ['config', '--no-includes', '--file', '-', '--list', '--name-only'], { env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' }, maxBuffer: max, timeout: 5000 });
      let writeError;
      checked.child.stdin
        .on('error', error => {
          writeError = error;
        })
        .end(bytes);
      await checked;
      if (writeError) return { state: 'validation unavailable' };
      return { state: 'valid', bytes, hash };
    } catch (error) {
      if (error.code === 128 && /bad config line|invalid config file/i.test(error.stderr)) return { state: 'malformed', bytes, hash };
      return { state: 'validation unavailable' };
    }
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : error.code === 'ELOOP' ? 'unsafe' : 'unreadable', code: error.code };
  } finally {
    await file?.close();
  }
}

async function writePrivate(path, bytes) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function auditGitConfig(args, { env = process.env, log = console.log, authenticate = assertGhAuthenticatedInToolEnv } = {}) {
  const [scope, option, approval] = args;
  if (!['legacy', 'xdg'].includes(scope) || !(args.length === 1 || (args.length === 3 && option === '--restore' && /^[0-9a-f]{64}$/.test(approval)))) {
    log('Usage: hive-manager audit-config git legacy|xdg [--restore PLAN_SHA256]');
    return 1;
  }
  const auth = await authenticate({ toolEnv: env }).then(
    () => 'verified',
    e => (e.code === 'GH_AUTH_REQUIRED' ? 'reauthentication required' : 'unverified')
  );
  log('GitHub authentication ' + auth);
  if (!env.HOME || env.GIT_CONFIG_GLOBAL !== undefined) {
    log('Default Git configuration scope unavailable. Check the active override.');
    return 1;
  }
  const path = scope === 'legacy' ? join(env.HOME, '.gitconfig') : join(env.XDG_CONFIG_HOME || join(env.HOME, '.config'), 'git/config');
  let stagedFile;
  const lock = path + '.lock';
  const ownsLock = async () => {
    const held = await stagedFile.stat();
    const current = await lstat(lock);
    return held.dev === current.dev && held.ino === current.ino;
  };
  try {
    const parent = dirname(path);
    const directory = await stat(parent);
    if ((await realpath(parent)) !== resolve(parent) || directory.uid !== process.getuid() || directory.mode & 0o022) {
      log('Unsafe Git configuration directory.');
      return 1;
    }
    const original = await inspect(path, env);
    log('Git ' + scope + ' source ' + original.state);
    if (original.state !== 'malformed') return original.state === 'valid' && !approval && auth === 'verified' ? 0 : 1;
    const candidate = await inspect(path + '.known-good', env);
    if (candidate.state !== 'valid') {
      log('No verified restore source. Place a trusted private copy beside the damaged file with suffix .known-good.');
      return 1;
    }
    const plan = digest(JSON.stringify([scope, original.hash, candidate.hash]));
    if (!approval) {
      log('After reviewing both files, authorize this restore with hive-manager audit-config git ' + scope + ' --restore ' + plan);
      return 1;
    }
    if (plan !== approval) {
      log('Restore plan changed. Run the audit again.');
      return 1;
    }
    stagedFile = await open(lock, 'wx', 0o600);
    await stagedFile.writeFile(candidate.bytes);
    await stagedFile.sync();
    const matchesPlan = async () => {
      const staged = await inspect(lock, env);
      const current = await inspect(path, env);
      if (staged.state === 'valid' && staged.hash === candidate.hash && current.state === 'malformed' && current.hash === original.hash && (await ownsLock())) return true;
      log('Git staging or source changed. Run the audit again.');
      return false;
    };
    if (!(await matchesPlan())) return 1;
    const suffix = '.damaged-' + randomUUID();
    await writePrivate(path + suffix, original.bytes);
    log('Original preserved beside the source with suffix ' + suffix);
    if (!(await matchesPlan())) return 1;
    await rename(lock, path);
    await stagedFile.close();
    stagedFile = undefined;
    const restored = await inspect(path, env);
    if (restored.state !== 'valid' || restored.hash !== candidate.hash) {
      log('Git restore could not be verified. Review the preserved original before retrying.');
      return 1;
    }
    log('Restored the selected Git configuration. GitHub credentials were left unchanged.');
    return 0;
  } catch (error) {
    log('Git configuration operation failed (' + (error.code || 'unknown') + '). Check file ownership, locks and write access.');
    return 1;
  } finally {
    if (stagedFile) {
      try {
        if (await ownsLock()) await unlink(lock);
      } catch (error) {
        log('Git staging cleanup failed (' + error.code + ').');
      } finally {
        await stagedFile.close();
      }
    }
  }
}
