// Scan the production tree, including CI, embedded command strings, indirect
// transports, and provider adapters. Never print a source line or arguments.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const policies = {
  http: [/\b(?:fetch\w*|request|requestJson|retryNetwork|WebSocket|EventSource|connect|createConnection|urlopen|download|axios|undici|curl|wget)\b|\b(?:https?|requests|urllib|socket|tls|net)\./i, 'Deadline through body read. Retry incomplete reads or proved unsent writes. Verify other writes.', 'issue-4452-network.test.mjs'],
  process: [/\b(?:exec(?:File)?(?:Sync)?|spawn(?:Sync)?|runCommand|runCmd|runShell|runProcess|shell|subprocess|commandStream|Bun.spawn)\b|\$\s*`/, 'Bound subprocess. Check command-specific state before retrying any mutation.', 'network-window-4419.test.mjs'],
  git: [/\b(?:git|gitWithRetry|runGit)\b.*\b(?:fetch|push|pull|clone|remote|ls-remote|submodule|lfs)\b/i, 'Fresh clone destination or read remote ref and compare expected SHA before another push.', 'repository-network-4419.test.mjs'],
  hosting: [/\b(?:gh|glab|bb|Octokit|runGh|ghApi|ghJson|ghPaginated|callGh|githubApi|githubRequest|getProvider|postComment|createIssue|createPullRequest|mergePullRequest)\b|\b(?:api|client|transport|provider)\s*\??\./i, 'Read all pages. Reconcile marker, remote identity or branch head before a second mutation.', 'issue-4452-capabilities.test.mjs'],
  checks: [/\b(?:\w*Checks|checkRuns|commitStatuses|statuses|ciState|ciStatus|workflowRuns|waitForCI)\b|check-runs|check-suites/i, 'Verify SHA, source and total. Incomplete evidence cannot authorize a merge.', 'issue-4452-ci.test.mjs'],
  bot: [/\b(?:teleproto|telegraf|telegram|callApi|getUpdates|setWebhook|webhook|reply|safeReply|\w*(?:SendMessage|EditMessageText)|sendDocument|getChat\w*|answerCbQuery|sendPhoto|editMessage\w*|polling)\b/i, 'Persist accepted update. Confirm with message ID. Converge known edits and hold unknown sends.', 'issue-4452-recovery.test.mjs'],
  social: [/\b(?:xBot|twitter|tweet\w*|webhooks?|discord|slack)\b/i, 'Reconcile remote post or incoming event ID. Suppress blind repeat on ambiguous publication.', 'x-bot.test.mjs'],
  agent: [/\b(?:agent-commander|\w*AgentCommander\w*|execute\w*Tool|run\w*Agent|run\w*Tool|\w*Stream|startServer|acp|mcp|sse)\b/i, 'Confirm terminal event and worker identity. Resume from persisted session when supported.', 'provider-transient-recovery-3831.test.mjs'],
  identity: [/\b(?:\w*(?:Auth|Limits|Quota|Usage|Login|RefreshToken)\w*|oauth)\b/i, 'Retry reads. Preserve credentials and mark unavailable until verified.', 'issue-4053-retryable-auth-and-limits.test.mjs'],
  manager: [/\b(?:ssh|scp|sftp|rsync|proxy|\w*Proxy|tunnel|hive-manager|\w*Remote\w*)\b/i, 'Verify remote owner, selected release and readiness before handoff or rollback.', 'issue-4452-controller.test.mjs'],
  image: [/\b(?:docker|dockerode|podman|buildx|kubernetes|kubectl|helm|\w*Docker\w*|imagePullPolicy|FROM)\b(?!\s*['"])/, 'Check image digest, labels, execution and container state before launch or cleanup.', 'docker-pull-detached-3207.test.mjs'],
  package: [/\b(?:use-m|useWithRetry|npm|npx|pnpm|yarn|apt-get|pip|brew|cargo|rustup|apk|bunx|bun install)\b/i, 'Bound downloads. Verify installed version and checksum. Check registry before publishing.', 'test-npm-install-with-retry-1903.mjs'],
  attachment: [/\b(?:\w*(?:Artifact|AttachLogs|Upload|Download|Gist)\w*|sendDocument|getFile)\b/i, 'Verify published link and content. Keep local source pending on failure.', 'test-attach-logs-safety-net-1952.mjs'],
  telemetry: [/\b(?:Sentry|\w*Telemetry\w*|captureException|captureMessage|posthog|analytics)\b/i, 'Redact and isolate optional telemetry from task completion.', 'test-token-telemetry-sanitization-2119.mjs'],
  automation: [/\b(?:uses:|schedule:|workflow_dispatch:|repository_dispatch:|workflow_call:|workflow_run:|cron:|gh workflow|gh run|actions\.)/, 'Inspect job, artifact and release identity before rerun. Retain incomplete check state.', 'ci-workflow-timeouts-2082.test.mjs'],
  dependency: [/\b(?:import\s*\(|require\(|from\s+)\s*['"][a-z@]|^\s*import\s+[a-z]|^\s*from\s+[a-z]/i, 'Review indirect imports for SDK or delegated network work and register new transports.', 'network-eslint-4335.test.mjs'],
};
export const manifest = 'docs/case-studies/issue-4452/network-inventory.json';

export function inventory(report) {
  const files = execFileSync('git', ['ls-files', '-z', '--', 'src', 'scripts', 'coolify', 'helm', '.github', ':(top,glob)*'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const result = {};
  for (const file of files.sort()) {
    if (file === 'scripts/network-inventory.mjs' || !/(?:\.(?:[cm]?[jt]s|py|sh|ya?ml|patch)|Dockerfile[^/]*|\/docker|package\.json)$/.test(file)) continue;
    const records = [];
    const counts = {};
    const source = readFileSync(file, 'utf8');
    const lines = file === 'package.json' ? [...Object.keys(JSON.parse(source).dependencies), ...Object.values(JSON.parse(source).scripts)] : source.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (/^\s*(?:\/\/|#|\*|$)/.test(line)) continue;
      for (const [family, [pattern, policy, check]] of Object.entries(policies)) {
        if (!pattern.test(line) && !(family === 'dependency' && file === 'package.json')) continue;
        counts[family] = (counts[family] || 0) + 1;
        records.push([family, line.trim()]);
        report?.(file, index + 1, family, policy, check);
      }
    }
    if (records.length) {
      const fingerprint = createHash('sha256').update(JSON.stringify(records)).digest('hex').slice(0, 16);
      result[file] = [
        fingerprint,
        ...Object.keys(counts)
          .sort()
          .map(key => key + '=' + counts[key]),
      ].join(' ');
    }
  }
  return result;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--snapshot')) console.log(JSON.stringify(inventory(), null, 2));
  else inventory((file, line, family, policy, check) => console.log([file + ':' + line, family, policy, 'tests/' + check].join('\t')));
}
