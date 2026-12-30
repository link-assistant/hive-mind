/** @hive-mind-test-suite default,pr-essential */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFixRepository, partitionFixArgs } from '../src/lib/cli/fix/args.mjs';
import { buildFixCommandArgs } from '../src/lib/telegram/commands/telegram-fix-args.mjs';
import { buildTaskRepositoryCommandArgs } from '../src/lib/telegram/commands/telegram-task-command.mjs';

for (const repo of ['https://github.com/a/b', 'https://gitlab.com/a/g/b', 'https://bitbucket.org/a/b']) {
  test('selects only the positional target across CLI and Telegram for ' + repo, () => {
    const argv = ['--base-branch', 'release/dev', '--model', 'vendor/model', repo, '--ci-cd', '--no-solve'];
    const parsed = partitionFixArgs(argv);
    assert.equal(parsed.repository.url, repo);
    assert.deepEqual(parsed.passthrough, argv.slice(0, 4));
    const command = argv.join(' ');
    assert.deepEqual(buildFixCommandArgs('/fix ' + command).args, [repo, ...argv.slice(0, 4), '--ci-cd', '--no-solve']);
    assert.equal(buildTaskRepositoryCommandArgs('/task ' + command).repository.url, repo);
  });
}
test('a repository-like value cannot become the only target or be moved by value', () => {
  for (const flag of ['--working-directory', '--worker-model', '-m', '-b', '--baseBranch', '--fallback-model']) {
    assert.equal(buildFixCommandArgs('/fix ' + flag + ' a/b').repository, null);
    assert.equal(partitionFixArgs(['--ci-cd', flag, 'a/b']).repository, null);
  }
  assert.deepEqual(buildFixCommandArgs('/fix -b a/b --dry-run a/b').args, ['https://github.com/a/b', '-b', 'a/b', '--dry-run', '--ci-cd']);
});
test('invalid path components or conflicting targets do not select a repository for maintenance', () => {
  for (const value of ['https://github.com/../b', 'a/..', 'a//b', 'https://github.com/a/./', './b']) assert.equal(parseFixRepository(value), null, value);
  assert.equal(buildTaskRepositoryCommandArgs('/task --ci-cd a/b c/d').repository, null);
  assert.equal(buildFixCommandArgs('/fix a/b c/d').repository, null);
  assert.equal(partitionFixArgs(['a/b', 'c/d', '--ci-cd']).repository, null);
});

test('a bare orchestrator switch keeps the next repository and clone URLs normalize consistently', () => {
  assert.equal(buildFixCommandArgs('/fix --use-orchestrator https://github.com/a/b.git/').repository.url, 'https://github.com/a/b');
});

test('an automatic resume replaces its own selectors and carries the caller’s flags', async () => {
  const { getPreservedSolveCliArgs } = await import('../src/lib/cli/solve/forwarded-args.mjs');
  const opts = ['--auto-merge', '--no-auto-continue', '-b', 'release/dev', '--think', 'high', '--', '--auto-restart'];
  assert.deepEqual(getPreservedSolveCliArgs({ rawArgs: ['url', '--worker-model', 'vendor/model', '--resume', 'old', ...opts] }), ['--auto-merge', '-b', 'release/dev', '--think', 'high']);
});
