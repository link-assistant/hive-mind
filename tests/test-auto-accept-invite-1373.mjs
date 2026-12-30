#!/usr/bin/env node

/**
 * Unit tests for --auto-accept-invite option (Issue #1373)
 *
 * Tests the autoAcceptInviteForRepo function logic by simulating:
 * - Accepting a matching repository invitation
 * - Accepting a matching organization invitation
 * - Skipping non-matching invitations
 * - Handling missing invitations gracefully
 * - Case-insensitive matching
 *
 * @see https://github.com/link-assistant/hive-mind/issues/1373
 */

import { autoAcceptInviteForRepo } from '../src/lib/github/repositories/accept-invite.mjs';

console.log('🧪 Running --auto-accept-invite unit tests (Issue #1373)...\n');
console.log('='.repeat(80));
console.log('Test Suite: autoAcceptInviteForRepo logic');
console.log('='.repeat(80));
console.log();

let passed = 0;
let failed = 0;

// Exercise the actual selection and verification paths, substituting only gh.
function autoAcceptInviteForRepoWithMocks(owner, repo, { repoInvitations, orgMemberships, execCalls }) {
  const run = async cmd => {
    if (cmd === 'gh api /user/repository_invitations --paginate --slurp') return { stdout: JSON.stringify([repoInvitations]) };
    if (cmd === 'gh api /user/memberships/orgs --paginate --slurp') return { stdout: JSON.stringify([orgMemberships]) };
    execCalls.push(cmd);
    if (cmd.includes('/repository_invitations/')) return { stdout: 'HTTP/2.0 204 No Content\r\n\r\n' };
    return { stdout: JSON.stringify({ state: 'active', organization: { login: owner } }) };
  };
  return autoAcceptInviteForRepo(owner, repo, async () => {}, false, { run, installationToken: false });
}

const testCases = [
  {
    name: 'Accepts matching repository invitation',
    owner: 'myorg',
    repo: 'myrepo',
    repoInvitations: [
      { id: 101, repository: { full_name: 'myorg/myrepo' } },
      { id: 102, repository: { full_name: 'otherorg/otherrepo' } },
    ],
    orgMemberships: [],
    expectedResult: { acceptedRepo: true, acceptedOrg: false },
    expectedExecCalls: ['gh api -X PATCH /user/repository_invitations/101 --include'],
    expectedNotExecCalls: ['gh api -X PATCH /user/repository_invitations/102 --include'],
  },
  {
    name: 'Accepts matching organization invitation',
    owner: 'myorg',
    repo: 'myrepo',
    repoInvitations: [],
    orgMemberships: [
      { state: 'pending', organization: { login: 'myorg' } },
      { state: 'active', organization: { login: 'anotherog' } },
    ],
    expectedResult: { acceptedRepo: false, acceptedOrg: true },
    expectedExecCalls: ['gh api -X PATCH /user/memberships/orgs/myorg -f state=active'],
    expectedNotExecCalls: ['gh api -X PATCH /user/memberships/orgs/anotherog -f state=active'],
  },
  {
    name: 'Accepts both repository and organization invitations',
    owner: 'myorg',
    repo: 'myrepo',
    repoInvitations: [{ id: 201, repository: { full_name: 'myorg/myrepo' } }],
    orgMemberships: [{ state: 'pending', organization: { login: 'myorg' } }],
    expectedResult: { acceptedRepo: true, acceptedOrg: true },
    expectedExecCalls: ['gh api -X PATCH /user/repository_invitations/201 --include', 'gh api -X PATCH /user/memberships/orgs/myorg -f state=active'],
    expectedNotExecCalls: [],
  },
  {
    name: 'Skips non-matching repository invitations',
    owner: 'myorg',
    repo: 'myrepo',
    repoInvitations: [
      { id: 301, repository: { full_name: 'otherorg/otherrepo' } },
      { id: 302, repository: { full_name: 'myorg/differentrepo' } },
    ],
    orgMemberships: [],
    expectedResult: { acceptedRepo: false, acceptedOrg: false },
    expectedExecCalls: [],
    expectedNotExecCalls: ['gh api -X PATCH /user/repository_invitations/301 --include', 'gh api -X PATCH /user/repository_invitations/302 --include'],
  },
  {
    name: 'Skips non-pending (active) organization memberships',
    owner: 'myorg',
    repo: 'myrepo',
    repoInvitations: [],
    orgMemberships: [{ state: 'active', organization: { login: 'myorg' } }],
    expectedResult: { acceptedRepo: false, acceptedOrg: false },
    expectedExecCalls: [],
    expectedNotExecCalls: ['gh api -X PATCH /user/memberships/orgs/myorg -f state=active'],
  },
  {
    name: 'Handles empty invitation lists gracefully',
    owner: 'myorg',
    repo: 'myrepo',
    repoInvitations: [],
    orgMemberships: [],
    expectedResult: { acceptedRepo: false, acceptedOrg: false },
    expectedExecCalls: [],
    expectedNotExecCalls: [],
  },
  {
    name: 'Case-insensitive repository name matching',
    owner: 'MyOrg',
    repo: 'MyRepo',
    repoInvitations: [{ id: 401, repository: { full_name: 'myorg/myrepo' } }],
    orgMemberships: [],
    expectedResult: { acceptedRepo: true, acceptedOrg: false },
    expectedExecCalls: ['gh api -X PATCH /user/repository_invitations/401 --include'],
    expectedNotExecCalls: [],
  },
  {
    name: 'Case-insensitive organization name matching',
    owner: 'MyOrg',
    repo: 'myrepo',
    repoInvitations: [],
    orgMemberships: [{ state: 'pending', organization: { login: 'myorg' } }],
    expectedResult: { acceptedRepo: false, acceptedOrg: true },
    expectedExecCalls: ['gh api -X PATCH /user/memberships/orgs/myorg -f state=active'],
    expectedNotExecCalls: [],
  },
  {
    name: 'Does not accept invitations for different repository in same org',
    owner: 'myorg',
    repo: 'specific-repo',
    repoInvitations: [
      { id: 501, repository: { full_name: 'myorg/other-repo' } },
      { id: 502, repository: { full_name: 'myorg/specific-repo' } },
    ],
    orgMemberships: [],
    expectedResult: { acceptedRepo: true, acceptedOrg: false },
    expectedExecCalls: ['gh api -X PATCH /user/repository_invitations/502 --include'],
    expectedNotExecCalls: ['gh api -X PATCH /user/repository_invitations/501 --include'],
  },
];

for (const testCase of testCases) {
  const execCalls = [];
  let success = true;
  const failures = [];

  try {
    const result = await autoAcceptInviteForRepoWithMocks(testCase.owner, testCase.repo, {
      repoInvitations: testCase.repoInvitations,
      orgMemberships: testCase.orgMemberships,
      execCalls,
    });

    // Check result
    if (result.acceptedRepo !== testCase.expectedResult.acceptedRepo) {
      success = false;
      failures.push(`Expected acceptedRepo=${testCase.expectedResult.acceptedRepo}, got ${result.acceptedRepo}`);
    }
    if (result.acceptedOrg !== testCase.expectedResult.acceptedOrg) {
      success = false;
      failures.push(`Expected acceptedOrg=${testCase.expectedResult.acceptedOrg}, got ${result.acceptedOrg}`);
    }

    // Check exec calls that should have been made
    for (const expectedCall of testCase.expectedExecCalls) {
      if (!execCalls.includes(expectedCall)) {
        success = false;
        failures.push(`Expected exec call not made: "${expectedCall}"`);
      }
    }

    // Check exec calls that should NOT have been made
    for (const notExpectedCall of testCase.expectedNotExecCalls) {
      if (execCalls.includes(notExpectedCall)) {
        success = false;
        failures.push(`Unexpected exec call was made: "${notExpectedCall}"`);
      }
    }
  } catch (err) {
    success = false;
    failures.push(`Threw exception: ${err.message}`);
  }

  if (success) {
    console.log(`✅ PASS: ${testCase.name}`);
    passed++;
  } else {
    console.log(`❌ FAIL: ${testCase.name}`);
    for (const failure of failures) {
      console.log(`   ${failure}`);
    }
    failed++;
  }
}

console.log();
console.log('='.repeat(80));
console.log('Test Summary');
console.log('='.repeat(80));
console.log(`Total tests:  ${testCases.length}`);
console.log(`Passed:       ${passed} ✅`);
console.log(`Failed:       ${failed} ${failed > 0 ? '❌' : ''}`);
console.log('='.repeat(80));
console.log();

if (failed === 0) {
  console.log('🎉 All tests passed!');
  console.log();
  console.log('📝 Issue #1373 requirements verified:');
  console.log('   ✅ Accepts only the invitation for the specific repository (not all)');
  console.log('   ✅ Accepts only the invitation for the specific organization (not all)');
  console.log('   ✅ Case-insensitive matching for owner and repo names');
  console.log('   ✅ Handles empty invitation lists gracefully');
  console.log('   ✅ Does not accept invitations for other repos in the same org');
  console.log('   ✅ Skips non-pending (active) organization memberships');
  console.log();
  process.exit(0);
} else {
  console.log(`❌ ${failed} test(s) failed!`);
  console.log();
  process.exit(1);
}
