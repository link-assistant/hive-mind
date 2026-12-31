// Self-contained so callers can run it inside a deployment with its installed codec.
export async function readExecutionStore({ allowMissing = false, appFolder } = {}) {
  const { access, constants, lstat, open, realpath, stat } = await import('node:fs/promises');
  const { TextDecoder } = await import('node:util');
  const { createRequire } = await import('node:module');
  const { homedir } = await import('node:os');
  const { delimiter, join, resolve } = await import('node:path');
  const folder = appFolder || process.env.START_APP_FOLDER || join(homedir(), '.start-command');
  let fd;
  try {
    fd = await open(join(folder, 'executions.lino'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') {
      for (const name of ['executions.links', 'executions.decoded.js.json']) {
        try {
          await lstat(join(folder, name));
        } catch (legacy) {
          if (legacy.code === 'ENOENT') continue;
          throw legacy;
        }
        throw error;
      }
      return [];
    }
    throw error;
  }

  let source;
  try {
    const initial = await fd.stat();
    const { size } = initial;
    if (!initial.isFile() || size > 16 * 1024 ** 2) throw new Error('Execution store exceeded its read budget or is not a regular file.');
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead: count } = await fd.read(bytes, offset, bytes.length - offset);
      if (!count) break;
      offset += count;
    }
    const changed = current => ['dev', 'ino', 'size', 'ctimeMs', 'mtimeMs'].some(key => current[key] !== initial[key]);
    if (offset !== size || changed(await fd.stat()) || changed(await lstat(join(folder, 'executions.lino')))) throw new Error('Execution store changed while reading it.');
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
  } finally {
    await fd.close();
  }
  if (!source.trim()) return [];

  let records;
  try {
    records = JSON.parse(source);
  } catch {
    let cli;
    for (const directory of (process.env.PATH ?? '/usr/bin:/bin').split(delimiter)) {
      const candidate = resolve(directory, '$');
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isFile()) {
          cli = candidate;
          break;
        }
      } catch {
        // Continue searching PATH.
      }
    }
    if (!cli) throw new Error('Cannot locate the installed start-command codec.');
    const require = createRequire(await realpath(cli));
    records = require('lino-objects-codec').decode({ notation: source });
  }
  if (!Array.isArray(records)) throw new Error('Invalid start-command execution store.');
  return records;
}
