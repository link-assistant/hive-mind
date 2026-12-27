#!/usr/bin/env node
/* global console, process */
// Issue #4221: check the freshness gate's built-in engines-range parser.
// Usage: node experiments/issue-4221/node-range.mjs
import { satisfiesNodeRange } from '../../src/lib/github/automation/dependency-freshness.mjs';

const cases = [
  ['24.0.0', '^22.22.2 || ^24.15.0 || >=26.0.0', false],
  ['24.15.0', '^22.22.2 || ^24.15.0 || >=26.0.0', true],
  ['26.14.0', '^22.22.2 || ^24.15.0 || >=26.0.0', true],
  ['24.0.0', '>=20', true],
  ['24.0.0', '>= 26.13.1', false],
  ['24.0.0', '>=18.0.0 <25', true],
  ['24.0.0', '18 - 24', true],
  ['24.0.0', '20.x || 22.x', false],
  ['24.0.0', '*', true],
  ['0.0.5', '^0.0.3', false],
  ['1.3.0', '~1.2', false],
  ['24.0.0', 'node >= 20', null],
];
let failed = 0;
for (const [version, range, expected] of cases) {
  const actual = satisfiesNodeRange(version, range);
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${version} in "${range}" -> ${actual} (expected ${expected})`);
}
process.exit(failed ? 1 : 0);
