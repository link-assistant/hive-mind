import fs from 'node:fs/promises';
import path from 'node:path';

const inspect = async target => {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};
const completed = result => result && !result.signal && !result.killed && !result.timedOut && !result.error;

export const isTracked = async ({ $, tempDir, relPath }) => {
  if (!$) return false;
  try {
    const result = await $({ cwd: tempDir, mirror: false, signal: AbortSignal.timeout(30_000) })`git ls-files --error-unmatch ${relPath} 2>/dev/null`;
    // Only exit 1 conclusively establishes a pathspec miss.
    return completed(result) && [0, 1].includes(result.code) ? result.code === 0 : null;
  } catch {
    return null;
  }
};

export const excludeSkill = async ({ $, tempDir, dirs, header }) => {
  let target = path.join(tempDir, '.git', 'info', 'exclude');
  if ($) {
    const result = await $({ cwd: tempDir, mirror: false, signal: AbortSignal.timeout(30_000) })`git rev-parse --git-path info/exclude 2>/dev/null`;
    const value = result?.stdout?.toString().trim();
    if (!completed(result) || result.code !== 0 || !value) throw new Error('Unable to verify git exclude path');
    target = path.resolve(tempDir, value);
  }
  if (!(await inspect(path.join(tempDir, '.git'))) && !$) return;
  for (const dir of [path.dirname(target), path.dirname(path.dirname(target))]) if ((await inspect(dir))?.isSymbolicLink()) throw new Error('Symlinked git metadata directory');
  if ((await inspect(target))?.isSymbolicLink()) throw new Error('Symlinked git exclude file');
  const previous = await fs.readFile(target, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const lines = previous.split(/\r?\n/u);
  const entries = dirs.map(dir => '/' + dir.split(path.sep).join('/'));
  const missing = entries.filter(entry => !lines.includes(entry));
  if (!missing.length) return;
  const prefix = previous && !previous.endsWith('\n') ? '\n' : '';
  await fs.appendFile(target, prefix + (lines.includes(header) ? '' : header + '\n') + missing.join('\n') + '\n');
  const written = (await fs.readFile(target, 'utf8')).split(/\r?\n/u);
  if (!entries.every(entry => written.includes(entry))) throw new Error('Git exclude update unconfirmed');
};

// Walk each component separately. Recursive mkdir alone follows existing
// directory links and can put files outside the task checkout.
async function workspaceDirectory(root, relative) {
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try {
      await fs.mkdir(current);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!(await fs.lstat(current)).isDirectory()) throw new Error('Skill path is not a workspace directory');
  }
  return current;
}

async function installFiles(target, sourceDir, content) {
  const names = sourceDir ? await fs.readdir(sourceDir) : ['SKILL.md'];
  for (const name of names) {
    const dest = path.join(target, name);
    const source = sourceDir && path.join(sourceDir, name);
    const type = source && (await fs.lstat(source));
    if (type?.isDirectory()) {
      await installFiles(await workspaceDirectory(target, name), source);
      continue;
    }
    if (type && !type.isFile()) throw new Error('Expected a regular skill file');
    const data = source ? await fs.readFile(source) : Buffer.from(content);
    const existing = await inspect(dest);
    if (!existing) await fs.writeFile(dest, data, { flag: 'wx', mode: type?.mode });
    else if (!existing.isFile()) throw new Error('Unexpected skill file type');
    if (!(await fs.readFile(dest)).equals(data)) throw new Error('Skill content differs, keeping local file');
  }
}
export const installSkill = async ({ tempDir, relDir, sourceDir, content }) => {
  const target = await workspaceDirectory(tempDir, relDir);
  await installFiles(target, sourceDir, content);
  return target;
};

export const linkOrCopySkill = async ({ tempDir, relLinkDir, primaryAbsDir, sourceDir, content }) => {
  const primary = await workspaceDirectory(tempDir, path.relative(tempDir, primaryAbsDir));
  if (!(await fs.lstat(path.join(primary, 'SKILL.md'))).isFile()) throw new Error('Missing primary skill');
  const parent = await workspaceDirectory(tempDir, path.dirname(relLinkDir));
  const link = path.join(tempDir, relLinkDir);
  const relative = path.relative(parent, primaryAbsDir);
  const existing = await inspect(link);
  if (existing?.isSymbolicLink()) {
    if ((await fs.readlink(link)) !== relative) throw new Error('Keeping unrelated workspace symlink');
    await fs.access(path.join(link, 'SKILL.md'));
    return 'symlink';
  }
  if (!existing) {
    try {
      await fs.symlink(relative, link, 'dir');
      return 'symlink';
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    }
  }
  await installSkill({ tempDir, relDir: relLinkDir, sourceDir, content });
  return 'copy';
};
