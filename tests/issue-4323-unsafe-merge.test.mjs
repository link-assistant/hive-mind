/** @hive-mind-test-suite default */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SOLVE_OPTION_DEFINITIONS } from '../src/lib/cli/solve/config.mjs';
import { attemptUnsafeMerge } from '../src/lib/github/merge/unsafe-merge.mjs';

const headRefOid = 'a'.repeat(40);
async function run({ argv = {}, isPrUrl = true, state = 'OPEN', after = 'MERGED', head = headRefOid, mergeCode = 0 } = {}) {
  const commands = [];
  const warnings = [];
  const target = { owner: 'org', repo: 'repo', number: 300, isValid: true, isPrUrl };
  const githubLib = { ghPrView: async () => ({ code: 0, data: { number: 300, state: commands.length ? after : state, headRefOid: head, baseRefName: 'main' } }) };
  const result = await attemptUnsafeMerge({
    target,
    argv: { unsafeForcedAutoMerge: true, ...argv },
    githubLib,
    log: async line => warnings.push(line),
    $:
      () =>
      async (strings, ...args) => {
        commands.push(String.raw(strings, ...args));
        return { code: mergeCode };
      },
  });
  return { commands, warnings, ...result };
}

test('unsafe merge is off by default and explicitly pins a single admin attempt to the named PR head', async () => {
  assert.equal(SOLVE_OPTION_DEFINITIONS['unsafe-forced-auto-merge'].default, false);
  const { code, commands, warnings } = await run();
  assert.equal(code, 0);
  assert.deepEqual(commands, [`gh pr merge 300 --repo org/repo --admin --merge --match-head-commit ${headRefOid}`]);
  assert.match(warnings[0], /without solver review, security or CI checks/);
});

test('read-only modes, ambiguous targets and a changed base never merge', async () => {
  for (const options of [{ argv: { dryRun: true } }, { argv: { onlyPrepareCommand: true } }, { isPrUrl: false }, { argv: { unsafeForcedAutoMerge: false } }, { state: 'CLOSED' }, { head: '' }, { argv: { baseBranch: 'release' } }]) {
    const { commands, code } = await run(options);
    assert.deepEqual(commands, []);
    assert.equal(code, options.argv?.dryRun || options.argv?.onlyPrepareCommand ? 0 : 1);
  }
});

test('denial and an unconfirmed merge terminate unsuccessfully without retrying', async () => {
  for (const options of [{ mergeCode: 1 }, { after: 'OPEN' }]) {
    const { commands, code } = await run(options);
    assert.equal(code, 1);
    assert.equal(commands.length, 1);
  }
});

test('an explicit merge needs the same pull, base and head on readback even after an interrupted response', async () => {
  async function attempt({ before = {}, after = {}, lost = false } = {}) {
    let writes = 0;
    let reads = 0;
    const result = await attemptUnsafeMerge({
      target: { owner: 'org', repo: 'repo', number: 300, isValid: true, isPrUrl: true },
      argv: { unsafeForcedAutoMerge: true },
      log: async () => {},
      githubLib: {
        ghPrView: async () => {
          reads++;
          return { code: 0, data: { number: 300, headRefOid, baseRefName: 'main', state: writes ? 'MERGED' : 'OPEN', ...(writes ? after : before) } };
        },
      },
      $: () => async () => {
        writes++;
        if (lost) throw new Error('EOF');
        return { code: 0 };
      },
    });
    return { ...result, writes, reads };
  }
  for (const before of [{ number: 301 }, { baseRefName: null }, { errors: [{}] }]) {
    const outcome = await attempt({ before });
    assert.equal(outcome.writes, 0);
    assert.equal(outcome.code, 1);
  }
  for (const after of [{ number: 301 }, { baseRefName: 'release' }, { errors: [{}] }, { headRefOid: 'b'.repeat(40) }]) {
    const outcome = await attempt({ after });
    assert.equal(outcome.writes, 1);
    assert.equal(outcome.code, 1);
  }
  const uncertain = await attempt({ lost: true });
  assert.equal(uncertain.writes, 1);
  assert.equal(uncertain.reads, 2);
  assert.equal(uncertain.code, 1);
  assert.match(uncertain.message, /observed.*merged/i);
});
