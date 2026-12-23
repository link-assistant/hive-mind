// Older command builders use gh's argument and JSON conventions. Route those
// commands at the shared execution boundary without changing PATH, the shell,
// the retry classifier, or interpolated (user-controlled) argument values.
import { fileURLToPath } from 'node:url';
import { currentHost, currentTarget } from './context.mjs';
import { missingFeature } from './transport.mjs';

const adapter = fileURLToPath(new URL('./adapter.mjs', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function prefix() {
  const { owner, repo } = currentTarget();
  return [process.execPath, adapter, currentHost().name, owner && repo ? `${owner}/${repo}` : '-'];
}
export const adapterCommand = () => prefix().map(quote).join(' ');
const leading = /^(\s*(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s]+)\s*&&\s*)?)gh(?=\s)/;
const replaceCommand = command => command.replace(leading, (_, before) => before + adapterCommand());

function unavailable(result) {
  if (!result || result.code === 0) return false;
  const stderr = result.stderr?.toString() ?? '';
  const diagnostic = result.code === 127 ? stderr + '\n' + (result.stdout?.toString() ?? '') : stderr;
  return missingFeature({ ...result, code: result.code, stderr }) || /(?:^|:\s*)gh: (?:command )?not found/m.test(diagnostic);
}
async function route(native, fallback) {
  if (currentHost().name !== 'github') return fallback();
  let result;
  try {
    result = await native();
  } catch (error) {
    if (!unavailable(error)) throw error;
    return fallback();
  }
  return unavailable(result) ? fallback() : result;
}
export function runShell(exec, command, ...options) {
  if (!leading.test(command)) return exec(command, ...options);
  return route(
    () => exec(command, ...options),
    () => exec(replaceCommand(command), ...options)
  );
}
export const routeRunner =
  run =>
  (command, args, ...options) => {
    if (command !== 'gh') return run(command, args, ...options);
    return route(
      () => run(command, args, ...options),
      () => {
        const [executable, ...rest] = prefix();
        return run(executable, [...rest, ...args], ...options);
      }
    );
  };
export function runTemplate(dollar, strings, ...values) {
  if (!leading.test(strings[0])) return dollar(strings, ...values);
  return route(
    () => dollar(strings, ...values),
    () => {
      const rewrite = parts => [replaceCommand(parts[0]), ...parts.slice(1)];
      const template = Object.assign(rewrite(strings), { raw: rewrite(strings.raw || strings) });
      return dollar(template, ...values);
    }
  );
}
