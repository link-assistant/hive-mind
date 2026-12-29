// @hive-mind-test-suite default,pr-essential
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { inventory, manifest, policies } from '../scripts/network-inventory.mjs';

test('review new network boundaries, provider imports and missing recovery checks', () => {
  const reviewed = JSON.parse(readFileSync(manifest, 'utf8'));
  const seen = new Set();
  const actual = inventory((file, line, family) => seen.add(family));
  const changed = [...new Set([...Object.keys(reviewed), ...Object.keys(actual)])].filter(file => reviewed[file] !== actual[file]);
  assert.deepEqual(changed, [], 'Review network operations with node scripts/network-inventory.mjs and add recovery tests before updating the snapshot for ' + changed.slice(0, 10).join(', '));
  for (const [name, [, policy, check]] of Object.entries(policies)) {
    assert.ok(seen.has(name), name);
    assert.ok(policy && existsSync('tests/' + check), name + ' missing recovery check');
  }
});
