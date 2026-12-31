/** @hive-mind-test-suite default,pr-essential */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupUpstreamAndSync } from '../src/lib/github/repositories/fork-sync.mjs';

const upstream = 'a'.repeat(40);
const fork = 'b'.repeat(40);
const ok = (stdout = '') => ({ code: 0, stdout });
const stale = { code: 1, stdout: '', stderr: '! [rejected] main -> main (fetch first)' };

async function sync({ allow = false, owner = 'me', partial, push, dirty, wrongRemote, receipt = upstream, branch = 'main' } = {}) {
  const calls = [],
    logs = [],
    failures = [];
  const $ =
    options =>
    async (strings, ...values) => {
      const cmd = String.raw(strings, ...values);
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.mirror, false);
      calls.push(cmd);
      if (partial && cmd.includes(partial)) return { ...ok(upstream), captureStatus: { stdout: 'truncated' } };
      if (cmd === 'git remote') return ok('upstream\norigin');
      if (cmd.includes('remote get-url')) {
        const user = cmd.includes('upstream') ? 'team' : 'me';
        const url = 'https://github.com/' + user + '/project.git';
        return ok(wrongRemote && cmd.includes('--push') ? url + '\nhttps://github.com/other/project.git' : url);
      }
      if (cmd.includes('--show-current')) return ok(branch);
      if (cmd.includes('status')) return ok(dirty ? ' M recovered' : '');
      if (cmd.includes('.default_branch')) return ok('main');
      if (cmd.includes('.login')) return ok(owner);
      if (cmd.includes('rev-parse')) return ok(cmd.includes('origin/') && !cmd.includes('--verify') ? fork : upstream);
      if (cmd.includes('rev-list')) return ok('1');
      if (cmd.includes('git log')) return ok(fork + '\tAuthor\tSubject');
      if (cmd.includes('git push')) return push ? push(cmd) : ok();
      if (cmd.includes('ls-remote')) return ok((typeof receipt === 'function' ? receipt(calls) : receipt) + '\trefs/heads/main\n');
      return ok();
    };
  await setupUpstreamAndSync('/tmp/fixture', 'me/project', 'team/project', 'team', 'project', { allowForkDivergenceResolutionUsingForcePushWithLease: allow }, { $, log: async line => logs.push(line), safeExit: async (...args) => failures.push(args) });
  return { calls, logs, failures, pushes: calls.filter(cmd => cmd.startsWith('git push')) };
}

test('fork synchronization leaves recovery edits and unpublished local history intact', async () => {
  for (const options of [{ dirty: true }, { branch: 'topic' }, { owner: 'someone' }, { owner: '' }]) {
    const { calls, pushes } = await sync(options);
    assert.ok(!calls.some(cmd => /reset|checkout|switch/.test(cmd)));
    if (options.dirty) assert.ok(!calls.some(cmd => cmd.includes('git merge')));
    if ('owner' in options) assert.equal(pushes.length, 0);
  }
});

test('an unrelated or ambiguous push destination is never used', async () => {
  const result = await sync({ wrongRemote: true });
  assert.equal(result.pushes.length, 0);
  assert.equal(result.failures.length, 1);
});

test('a dropped push response requires exact readback and never causes a replay', async () => {
  for (const receipt of [upstream, fork]) {
    const result = await sync({
      receipt,
      push() {
        throw new Error('lost response');
      },
    });
    assert.equal(result.pushes.length, 1);
    assert.equal(result.failures.length, receipt === upstream ? 0 : 1);
    assert.ok(result.calls.some(cmd => cmd.includes('ls-remote')));
  }
});

test('force requires affirmative opt-in, complete comparison, an exact lease and verified readback', async () => {
  for (const partial of ['rev-list', 'git log', null]) {
    for (const allow of [true, 'false', false]) {
      const result = await sync({ allow, partial, receipt: fork, push: cmd => (cmd.includes('--force') ? ok() : stale) });
      assert.equal(result.failures.length, 1);
      const force = allow === true && !partial;
      assert.equal(result.pushes.length, force ? 2 : 1);
      if (force) assert.equal(result.pushes[1], 'git push --force-with-lease=refs/heads/main:' + fork + ' origin ' + upstream + ':refs/heads/main');
    }
  }
});

test('verified leased update refreshes the tracking ref and permission failures do not trigger force', async () => {
  const success = await sync({ allow: true, receipt: calls => (calls.some(x => x.includes('--force-with-lease')) ? upstream : fork), push: cmd => (cmd.includes('--force') ? ok() : stale) });
  assert.equal(success.pushes.length, 2);
  assert.equal(success.failures.length, 0);
  assert.ok(success.logs.at(-1).includes('Verified default'));
  for (const stderr of ['remote: Permission to me/project.git denied to someone.', '[remote rejected] main -> main (protected branch hook declined)']) {
    const result = await sync({ allow: true, receipt: fork, push: () => ({ ...stale, stderr }) });
    assert.equal(result.pushes.length, 1);
    assert.equal(result.failures.length, stderr.includes('Permission') ? 0 : 1);
  }
});
