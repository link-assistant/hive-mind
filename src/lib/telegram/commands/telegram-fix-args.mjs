// Shared by command handling and intake correlation. Keep parsing independent of bot startup.
import { FIX_MODES, parseFixRepository } from '../../cli/fix/args.mjs';
import { moveArgumentToFront, parseCommandArgs } from '../solve/command.mjs';

/**
 * `fix` requires a mode and `--ci-cd` was the only one for its first release,
 * so the chat command keeps implying it rather than making every user type it.
 * Any explicitly requested mode (e.g. `--update-all-dependencies`) wins: adding
 * `--ci-cd` on top would make the CLI reject the request as two modes at once.
 */
export function applyFixCommandDefaults(args) {
  const hasMode = args.includes('--cd-cd') || FIX_MODES.some(mode => args.includes(mode.flag));
  return hasMode ? args : [...args, '--ci-cd'];
}

export function findFixRepositoryArg(args) {
  return args.find(arg => !arg.startsWith('-') && parseFixRepository(arg)) || null;
}

export function buildFixCommandArgs(text) {
  const args = applyFixCommandDefaults(parseCommandArgs(text));
  const repositoryRaw = findFixRepositoryArg(args);
  const repository = repositoryRaw ? parseFixRepository(repositoryRaw) : null;
  return {
    // `fix` reads the repository from the first bare argument, so normalize the
    // shorthand (`owner/repo`) to a full URL and move it to the front.
    args: repository ? moveArgumentToFront(args, repository.url, value => parseFixRepository(value)?.url || value) : args,
    repositoryRaw,
    repository,
  };
}
