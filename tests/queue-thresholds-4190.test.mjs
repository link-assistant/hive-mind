/**
 * @hive-mind-test-suite default
 * Offline coverage for short-window and weekly queue admission (issue #4190).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { resolveClaudeAuthorityCredentialsPath } from '../src/lib/agents/claude/auth/authority.mjs';
import { formatCodexLimitsSection, formatUsageMessage, getCachedClaudeLimits, getCachedCodexLimits, getLimitCache, resolveLimitsCredentialPaths, resetLimitCache } from '../src/lib/limits/index.mjs';
import { DISPLAY_THRESHOLDS, QUEUE_CONFIG, resolveWeeklyQueueThreshold } from '../src/lib/queue/config.mjs';
import { checkApiLimits, checkSystemResources } from '../src/lib/telegram/solve/queue.throttling.mjs';

const fixtureHome = await mkdtemp(join(tmpdir(), 'queue-thresholds-4190-'));
after(() => rm(fixtureHome, { recursive: true, force: true }));
process.env.CODEX_HOME = join(fixtureHome, 'codex');
process.env.CLAUDE_CONFIG_DIR = join(fixtureHome, 'claude');
process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
process.env.HIVE_MIND_USE_ROUTER = '0';
const claudeCredentials = await resolveClaudeAuthorityCredentialsPath();
const codexCredentials = resolveLimitsCredentialPaths().codex;
for (const file of [claudeCredentials, codexCredentials]) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '{}');
}

const queue = { verbose: false, recordThrottle() {} };
const english = { locale: 'en' };
const expectedMetrics = {
  ram: 'RAM',
  cpu: 'CPU',
  disk: 'DISK',
  claude5Hour: 'CLAUDE_5_HOUR_SESSION',
  claudeWeekly: 'CLAUDE_WEEKLY',
  codex5Hour: 'CODEX_5_HOUR_SESSION',
  codexWeekly: 'CODEX_WEEKLY',
  antigravity5Hour: 'ANTIGRAVITY_5_HOUR_SESSION',
  antigravityWeekly: 'ANTIGRAVITY_WEEKLY',
  githubApi: 'GITHUB_API',
};

test('short window and resource defaults are 61.8% and weekly fallbacks are 97%', () => {
  assert.deepEqual(Object.keys(QUEUE_CONFIG.thresholds).sort(), Object.keys(expectedMetrics).sort());
  for (const [metric, alias] of Object.entries(expectedMetrics)) {
    const weekly = metric.endsWith('Weekly');
    assert.equal(QUEUE_CONFIG.thresholds[metric].value, weekly ? 0.97 : 0.618, metric);
    assert.equal(QUEUE_CONFIG[`${alias}_THRESHOLD`], weekly ? 0.97 : 0.618, alias);
    assert.equal(DISPLAY_THRESHOLDS[alias], weekly ? 97 : 61.8, alias);
  }
});

test('links notation and environment overrides take precedence over the default policy', { timeout: 15000 }, () => {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { QUEUE_CONFIG, DISPLAY_THRESHOLDS, resolveWeeklyQueueThreshold } from './src/lib/queue/config.mjs';
    console.log(JSON.stringify({
      disk: QUEUE_CONFIG.thresholds.disk, diskDisplay: DISPLAY_THRESHOLDS.DISK,
      github: QUEUE_CONFIG.thresholds.githubApi, legacyGithub: QUEUE_CONFIG.GITHUB_API_THRESHOLD,
      ram: QUEUE_CONFIG.thresholds.ram,
      claudeWeekly: resolveWeeklyQueueThreshold('claude', 500),
      codexWeekly: resolveWeeklyQueueThreshold('codex', 100),
      antigravity5Hour: QUEUE_CONFIG.thresholds.antigravity5Hour,
      antigravityWeekly: QUEUE_CONFIG.thresholds.antigravityWeekly,
    }));`,
    ],
    {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        HIVE_MIND_QUEUE_CONFIG: '((disk (61.8% reject)) (claude-weekly (0% reject)) (antigravity-weekly (80% reject)))',
        HIVE_MIND_DISK_THRESHOLD: '0.8',
        HIVE_MIND_GITHUB_API_THRESHOLD: '0.5',
        HIVE_MIND_GITHUB_API_STRATEGY: 'dequeue-one-at-a-time',
        HIVE_MIND_CLAUDE_WEEKLY_THRESHOLD: '0.8',
        HIVE_MIND_CODEX_WEEKLY_THRESHOLD: '0.75',
        HIVE_MIND_CODEX_WEEKLY_STRATEGY: 'enqueue',
        HIVE_MIND_ANTIGRAVITY_5_HOUR_SESSION_THRESHOLD: '0.55',
        HIVE_MIND_ANTIGRAVITY_5_HOUR_SESSION_STRATEGY: 'enqueue',
        HIVE_MIND_ANTIGRAVITY_WEEKLY_THRESHOLD: '0.75',
        HIVE_MIND_ANTIGRAVITY_WEEKLY_STRATEGY: 'enqueue',
      },
    }
  );
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), {
    disk: { value: 0.618, strategy: 'reject' },
    diskDisplay: 61.8,
    github: { value: 0.5, strategy: 'dequeue-one-at-a-time' },
    legacyGithub: 0.5,
    ram: { value: 0.618, strategy: 'enqueue' },
    claudeWeekly: { value: 0, strategy: 'reject' },
    codexWeekly: { value: 0.75, strategy: 'enqueue' },
    antigravity5Hour: { value: 0.55, strategy: 'enqueue' },
    antigravityWeekly: { value: 0.8, strategy: 'reject' },
  });
});

test('weekly reserve scales for other sizes and uses the fallback when size is unknown', () => {
  for (const tool of ['claude', 'codex']) {
    for (const [price, value] of [
      [20, 0.9],
      [100, 0.93],
      [125, 0.95],
      [200, 0.97],
      [500, 0.99],
      [2000, 0.99],
      [null, 0.97],
    ]) {
      assert.deepEqual(resolveWeeklyQueueThreshold(tool, price), { value, strategy: 'dequeue-one-at-a-time' });
    }
  }
});

for (const used of [3089, 3090]) {
  const atThreshold = used === 3090;
  test(`host and GitHub admission use ${used}/5000 before percentage rounding`, async () => {
    resetLimitCache();
    const cache = getLimitCache();
    const cpuLoad = { loadAvg5: used / 1000, cpuCount: 5, usageRatio: used / 5000, usagePercentage: 62 };
    const memory = { usedRatio: used / 5000, usedPercentage: 62, usedBytes: used, totalBytes: 5000 };
    const diskSpace = { ...memory, freePercentage: 38 };
    const githubRateLimit = { usedRatio: used / 5000, used, limit: 5000, usedPercentage: 62 };
    cache.set('cpu', { success: true, cpuLoad });
    cache.set('memory', { success: true, memory });
    cache.set('disk', { success: true, diskSpace });
    cache.set('github', { success: true, githubRateLimit });

    const host = await checkSystemResources(queue, 0, english);
    const github = await checkApiLimits(queue, true, 1, 'agent', english);
    assert.equal(host.ok, !atThreshold);
    assert.equal(github.ok, !atThreshold);
    assert.equal(host.reasons.length, atThreshold ? 3 : 0);
    assert.equal(github.reasons.length, atThreshold ? 1 : 0);
    for (const reason of [...host.reasons, ...github.reasons]) assert.match(reason, /threshold: 61\.8%/);
    assert.equal((await checkApiLimits(queue, false, 0, 'agent', english)).ok, true);
    const displayed = formatUsageMessage({}, diskSpace, githubRateLimit, cpuLoad, memory, null, [], english);
    assert.equal((displayed.match(/⚠️/gu) ?? []).length, atThreshold ? 4 : 0);
  });
}

for (const [tool, getCachedLimits] of [
  ['claude', getCachedClaudeLimits],
  ['codex', getCachedCodexLimits],
]) {
  test(`${tool} five-hour window switches to one at a time at 61.8%`, { timeout: 10000 }, async () => {
    for (const percentage of [61.79, 61.8]) {
      resetLimitCache();
      const atThreshold = percentage === 61.8;
      const usage = { currentSession: { percentage }, allModels: { percentage: 0 } };
      await getCachedLimits(false, { fetchLimits: async () => ({ success: true, usage }) });
      getLimitCache().set('github', { success: true, githubRateLimit: { usedPercentage: 0 } });
      const idle = await checkApiLimits(queue, false, 0, tool, english);
      const busy = await checkApiLimits(queue, true, 1, tool, english);
      assert.equal(idle.ok, true);
      assert.equal(idle.oneAtATime, atThreshold);
      assert.equal(busy.ok, !atThreshold);
      if (atThreshold) assert.match(busy.reasons[0], /threshold: 61\.8%/);
      const displayed = tool === 'codex' ? formatCodexLimitsSection({ success: true, usage }, null, english) : formatUsageMessage(usage, null, null, null, null, null, [], english);
      assert.equal(displayed.includes('61.8% ⚠️'), atThreshold);
    }
  });
}

function codexJwt(plan) {
  const claims = { 'https://api.openai.com/auth': { chatgpt_plan_type: plan } };
  return `synthetic.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.synthetic`;
}

for (const { name, tool, auth, plan, fiveHour, monthlyUsd, threshold } of [
  { name: 'Claude Pro from credentials', tool: 'claude', auth: { subscriptionType: 'pro' }, fiveHour: { utilization: 0 }, monthlyUsd: 20, threshold: 90 },
  { name: 'Claude Max tier from credentials', tool: 'claude', auth: { subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' }, fiveHour: { utilization: 0 }, monthlyUsd: 100, threshold: 93 },
  { name: 'Claude Ultra inferred from a weekly-only response', tool: 'claude', auth: { subscriptionType: 'max' }, monthlyUsd: 200, threshold: 97 },
  { name: 'Claude legacy Max 20x detected with a five-hour window', tool: 'claude', auth: { subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' }, fiveHour: { utilization: 0 }, monthlyUsd: 200, threshold: 97 },
  { name: 'Claude Max stays Max with a zero-use five-hour window', tool: 'claude', auth: { subscriptionType: 'max' }, fiveHour: { utilization: 0 }, monthlyUsd: 100, threshold: 93 },
  { name: 'Claude live Ultra overrides stored Max 5x', tool: 'claude', auth: { rateLimitTier: 'default_claude_max_5x' }, plan: 'ultra', fiveHour: { utilization: 0 }, monthlyUsd: 200, threshold: 97 },
  { name: 'Codex Pro 100 from access-token claims', tool: 'codex', auth: { access_token: codexJwt('pro_lite') }, monthlyUsd: 100, threshold: 93 },
  { name: 'Codex Pro 200 from the ID token when the access token is opaque', tool: 'codex', auth: { id_token: codexJwt('pro') }, monthlyUsd: 200, threshold: 97 },
  { name: 'Codex Pro 500 from the live plan over stale claims', tool: 'codex', auth: { access_token: codexJwt('prolite') }, plan: 'promax', monthlyUsd: 500, threshold: 99 },
  { name: 'Codex plan with an explicit monthly price', tool: 'codex', auth: {}, plan: 'pro_125', monthlyUsd: 125, threshold: 95 },
  { name: 'Codex weekly-only usage without a plan cannot determine the tier', tool: 'codex', auth: {}, monthlyUsd: null, threshold: 97 },
]) {
  test(`${name} changes admission and /limits at ${threshold}%`, { timeout: 10000 }, async t => {
    if (tool === 'claude') {
      await writeFile(claudeCredentials, JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic', ...auth } }));
    } else {
      await writeFile(codexCredentials, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'synthetic', ...auth } }));
    }
    let percentage;
    const request = t.mock.method(globalThis, 'fetch', async url => {
      if (tool === 'claude') {
        assert.match(String(url), /\/api\/oauth\/usage$/);
        return globalThis.Response.json({ five_hour: fiveHour, seven_day: { utilization: percentage }, plan_type: plan });
      }
      assert.match(String(url), /\/wham\/usage$/);
      return globalThis.Response.json({ rate_limit: { primary_window: { used_percent: percentage, limit_window_seconds: 604800 } }, plan_type: plan });
    });

    for (percentage of [61.8, threshold - 0.01, threshold]) {
      resetLimitCache();
      getLimitCache().set('github', { success: true, githubRateLimit: { usedPercentage: 0 } });
      const limits = await (tool === 'claude' ? getCachedClaudeLimits() : getCachedCodexLimits());
      assert.equal(limits.success, true, limits.error);
      assert.equal(limits.subscriptionMonthlyUsd, monthlyUsd);
      const throttled = percentage === threshold;
      const idle = await checkApiLimits(queue, false, 0, tool, english);
      const busy = await checkApiLimits(queue, true, 1, tool, english);
      assert.equal(idle.ok, true);
      assert.equal(idle.oneAtATime, throttled);
      assert.equal(busy.ok, !throttled);
      if (throttled) assert.match(busy.reasons[0], new RegExp(`threshold: ${threshold}%`));
      const displayOptions = { ...english, subscriptionMonthlyUsd: limits.subscriptionMonthlyUsd };
      const displayed = tool === 'codex' ? formatCodexLimitsSection(limits, null, displayOptions) : formatUsageMessage(limits.usage, null, null, null, null, null, [], displayOptions);
      assert.equal(displayed.includes(`${threshold}% ⚠️`), throttled);
      assert.equal(/5 hour session/.test(displayed), Boolean(fiveHour));
    }
    assert.equal(request.mock.callCount(), 3, 'Admission reused the three usage samples');
  });
}

test('unverified Codex admission preserves the dated blocker until a usable weekly meter returns', async () => {
  const admit = async result => {
    resetLimitCache();
    await getCachedCodexLimits(false, { fetchLimits: async () => result });
    getLimitCache().set('github', { success: true, githubRateLimit: { usedPercentage: 0 } });
    return checkApiLimits(queue, false, 0, 'codex', english);
  };
  const weekly = { success: true, usage: { allModels: { percentage: 5 } } };
  assert.equal((await admit({ ...weekly, additionalRateLimits: [{ limitReached: true }] })).ok, false);
  assert.match((await admit({ success: false, failureKind: 'auth' })).reasons.join(' '), /last blocked at/);
  assert.equal((await admit({ success: true, usage: {} })).ok, false);
  assert.equal((await admit(weekly)).ok, true);
});
