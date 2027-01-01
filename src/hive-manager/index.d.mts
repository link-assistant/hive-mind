export type HiveManagerErrorCode = 'INVALID_INPUT' | 'TASK_NOT_FOUND' | 'ATTEMPT_NOT_FOUND' | 'TASK_WINDOW_UNAVAILABLE' | 'START_COMMAND_UNAVAILABLE' | 'TASK_RECORDS_UNAVAILABLE' | 'DOCKER_INSPECTION_FAILED';

export class HiveManagerError extends Error {
  constructor(code: HiveManagerErrorCode, message: string);
  readonly code: HiveManagerErrorCode;
}

export interface TaskAttemptRecord {
  status?: string;
  sessionName?: string;
  exitReason?: string | null;
  launchSession?: string;
  exitCode?: number | null;
  startedAt?: string | null;
  endTime?: string | null;
  finishedAt?: string | null;
  logOffset?: number | null;
  command?: string;
  oomKilled?: boolean;
  memoryExhausted?: boolean;
}

export interface TaskRecord extends TaskAttemptRecord {
  uuid: string;
  session?: string;
  startTime?: string | null;
  paused?: boolean;
  logPath?: string | null;
  options?: { isolated?: string; sessionName?: string; launchPending?: boolean; resumeCount?: number | string; recoveryAttempts?: number | string };
  attempt?: { number?: number; startedAt?: string | null; logOffset?: number | null };
  attemptHistory?: readonly (TaskAttemptRecord & { number: number })[];
}

export interface TaskReportOptions {
  limit?: number;
}

export interface TaskReport {
  counts: { running: number; paused: number; succeeded: number; failed: number; stopped?: number; interrupted?: number; unknown: number };
  failures: { id: string; attempt?: number; attemptRole?: 'earlier' | 'latest'; latestOutcome?: keyof TaskReport['counts']; exitCode: number | null; finishedAt: string | null; memoryExhausted: boolean; reason: string | null }[];
}

export interface TaskFailureGroups {
  groups: {
    backend: 'docker' | 'screen' | 'tmux' | 'ssh' | 'local';
    kind: string;
    exitCode: number | null;
    signature?: TaskFailureSignature;
    count: number;
    latest: { id: string; attempt: number; finishedAt: string } | null;
  }[];
}

export type TaskFailureSignature = 'merge-prerequisite' | 'merge-prerequisite-unverified' | 'launch-failed' | 'launch-persistence-failed' | 'docker-mount-backing' | 'router-sidecar-launch' | 'alias-127' | 'codex-thread-history-corrupt' | 'codex-thread-history-notadb' | 'codex-no-rollout' | 'stream-close-timeout' | 'operator-stop' | 'memory-exhaustion' | 'cgroup-oom' | 'claude-oom' | 'agent-oom' | 'gemini-oom' | 'opencode-oom' | 'qwen-code-oom' | 'codex-oom' | 'repository-empty' | 'repository-network' | 'repository-tls' | 'repository-early-eof' | 'repository-invalid-index-pack' | 'repository-incomplete' | 'repository-clone' | 'repository-permission' | 'checkout-dirty' | 'auto-restart-limit' | 'no-progress' | 'same-ci-failure' | 'authentication' | 'codex-max-output-tokens' | 'tool-content-policy' | 'tool-sanitization' | 'tool-failure';

export interface TaskSelection {
  uuid: string;
  attempt?: number;
}

export interface TaskWindow {
  startedAt: string;
  /** Null while the selected attempt is running. */
  finishedAt: string | null;
}

export interface TaskEvidence {
  id: string;
  attempt: number;
  status?: string;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string;
  evidence: {
    available: boolean;
    signature?: TaskFailureSignature;
    bounded?: boolean;
    child?: { tool: string; code: number };
    launchFailure?: { code: 'LAUNCH_PERSISTENCE_FAILED'; uuid?: string; containerName?: string; running?: boolean; error?: string };
    taskNeverStarted?: boolean;
    zeroTurns?: boolean;
    turns?: number;
    noChanges?: boolean;
    possibleFalseSuccess?: boolean;
    solverSuccess?: boolean;
    confirmedSuccess?: boolean;
    incompleteEvidence?: boolean;
    decisionConflict?: boolean;
    decisionSource?: 'receipt';
    solveDecision?: { prUrl: string; at: string; decision: 'success' | 'stopped'; reason: string; checkedHeadSha?: string; developmentLogIncomplete?: boolean; publicationIncomplete?: boolean; logCommentId?: string };
    retries?: number;
    reconnects?: number;
    reconnectScan?: { from: number | null; to: number | null; complete: boolean; indexedThrough?: number; rotations?: number; beforeRotation?: number; unverifiedIndex?: number };
    repeatedCommands?: number[];
    repeatedToolCalls?: number[];
    repeatedMessages?: number[];
  };
}

export interface TaskRecordRepairOptions {
  /** Complete execution UUIDs. An empty list considers every record. */
  uuids?: readonly string[];
  /** Defaults to START_APP_FOLDER or ~/.start-command. */
  appFolder?: string;
}

export interface TaskRecordRepairPreview {
  mode: 'preview';
  outcomes: ({ uuid: string; state: 'eligible'; container: string } | { uuid: string; state: 'ambiguous' })[];
}

export function inspectTasks(tasks: readonly TaskRecord[], options?: TaskReportOptions): TaskReport;
export function groupTaskFailures(tasks: readonly TaskRecord[], options?: TaskReportOptions): TaskFailureGroups;
export function groupTaskFailuresBySignature(tasks: readonly TaskRecord[], options?: TaskReportOptions): Promise<TaskFailureGroups>;
export function classifyTaskFailure(attempt: TaskAttemptRecord, text?: string): TaskFailureSignature | undefined;
export function inspectTaskWindow(tasks: readonly TaskRecord[], selection: TaskSelection): TaskWindow;
export function collectTaskEvidence(tasks: readonly TaskRecord[], selection: TaskSelection): Promise<TaskEvidence>;
export function previewTaskRecordRepair(options?: TaskRecordRepairOptions): Promise<TaskRecordRepairPreview>;

export interface AutoFixOptions {
  name: string;
  /** Absolute path on the deployment host. */
  stateDir: string;
  socket?: string;
  variant?: 'plain' | 'dind';
  startDocker?: boolean;
  startInstance?: boolean;
  cleanupPreview?: string;
  repairRecords?: readonly string[];
  recovery?: { limit: number } | { execution: string; attempt: number; maxResumes?: number };
  minFreeGiB?: number;
  minMemoryMiB?: number;
}

export interface AutoFixTarget {
  name: string;
  stateDir: string;
  endpoint: string;
  variant: 'plain' | 'dind';
}

export interface AutoFixPhase {
  name: 'host-diagnostics' | 'docker' | 'preflight' | 'instance' | 'task-inventory' | 'scoped-cleanup' | 'record-repair' | 'recovery';
  state: 'completed' | 'blocked' | 'deferred' | 'skipped' | 'proposed' | 'reviewed';
  details?: unknown;
}

export interface AutoFixBlocker {
  phase: AutoFixPhase['name'];
  id?: string;
  reason: string;
}

export interface AutoFixRecoveryCandidate {
  id: string;
  attempt: number;
  nextAttempt: number;
  exitCode: number;
  finishedAt: string | null;
  recovery: 'telegram-alias' | 'memory-exhaustion';
  snapshot: { state: string; containerId?: string; writableLayerBytes?: number; requiredBytes?: number; availableBytes?: number };
  approval?: string;
  blocked?: string;
}

export type AutoFixAction = { type: 'start-docker' } | { type: 'start-instance'; id: string } | { type: 'scoped-cleanup'; approval: string } | { type: 'record-repair'; candidate: { uuid: string; state: 'eligible'; target: { id: string; name: string; startedAt: string } } } | { type: 'recovery'; candidate: AutoFixRecoveryCandidate };

export interface AutoFixPreview {
  mode: 'preview';
  target: AutoFixTarget;
  /** Null when the preview proposes no mutations. */
  approval: string | null;
  phases: AutoFixPhase[];
  blockers: AutoFixBlocker[];
  actions: AutoFixAction[];
}

export interface AutoFixReceipt {
  id: string;
  mode: 'apply';
  status: 'running' | 'completed' | 'blocked' | 'uncertain' | 'interrupted';
  target: AutoFixTarget;
  approval: string;
  afterInterruption: string | null;
  startedAt: string;
  finishedAt?: string;
  phases: AutoFixPhase[];
  blockers?: AutoFixBlocker[];
  actions: (AutoFixAction & {
    state: 'pending' | 'running' | 'completed' | 'blocked' | 'uncertain';
    startedAt?: string;
    finishedAt?: string;
    cleanupRunId?: string;
    result?: unknown;
  })[];
  error?: string;
}

export function previewAutoFix(options: AutoFixOptions): Promise<AutoFixPreview>;
export function applyAutoFix(options: AutoFixOptions, approval: string, control?: { afterInterruption?: string }): Promise<AutoFixReceipt>;
export function getAutoFixStatus(profile: Pick<AutoFixOptions, 'name'>, selection?: { runId?: string }): Promise<AutoFixReceipt | { status: 'idle' }>;

export type IncidentHostSignature = 'host-reboot' | 'host-reset' | 'daemon-restart';

export interface IncidentAttemptSelection {
  uuid: string;
  attempt: number;
  /** Hive Mind release recorded for this attempt. Overrides the batch version. */
  installedVersion?: string;
  hostSignature?: IncidentHostSignature;
}

export type IncidentBatchSelection = {
  /** Maximum number of selected failures. Defaults to 20 and can be at most 100. */
  limit?: number;
  /** Hive Mind release recorded for these attempts. */
  installedVersion?: string;
} & ({ attempts: readonly IncidentAttemptSelection[]; window?: never; executions?: never } | { attempts?: never; window: { from: string; to: string }; executions?: readonly string[] });

export type IncidentAction = 'create-issue' | 'comment' | 'regression-issue';

export interface IncidentPublicationPolicy {
  destination: string;
  visibility: 'public' | 'private';
  allow: readonly IncidentAction[];
  routes?: readonly { backend: 'docker' | 'screen' | 'tmux' | 'ssh' | 'local'; kind: string; exitCode: number | null; issue: number; signature?: string }[];
  includeLogEvidence?: boolean;
}

export interface IncidentLegacyLedger {
  reported: Readonly<Record<string, { url?: string; fixedUpstream?: boolean }>>;
}

export interface IncidentBatchEntry {
  id: string;
  attempt: number;
  backend: 'docker' | 'screen' | 'tmux' | 'ssh' | 'local';
  status?: 'launch-failed';
  exitCode: number | null;
  memoryExhausted: boolean;
  startedAt: string;
  finishedAt: string;
  installedVersion?: string;
  hostSignature?: IncidentHostSignature;
  /** Launcher recorded a later executed attempt with exit code zero. Delivery and merge require separate verification. */
  laterSucceeded: boolean;
  evidence: TaskEvidence['evidence'];
  route?: number;
  action?: IncidentAction | null;
  pending?: boolean;
  found?: { source: string; url: string | null; fixedUpstream?: boolean };
  closed?: {
    state: 'closed-issue-needs-version-review' | 'closed-after-installed-release' | 'possible-regression';
    relatedIssue: { url: string; state: 'closed' };
    installedVersion?: string;
    closedAt: string | null;
    releasedAt: string | null;
  } | null;
  report: { title: string; body: string };
}

export interface IncidentBatchPlan {
  schema: 1;
  selection: IncidentBatchSelection;
  policy: IncidentPublicationPolicy | null;
  usesLegacyLedger: boolean;
  entries: IncidentBatchEntry[];
  digest: string | null;
}

export interface IncidentBatchResult {
  destination: string;
  outcomes: ({
    id: string;
    attempt: number;
  } & ({ state: 'published'; url: string } | { state: 'already-reported' | 'known-fix-recorded'; url: string | null; source: string; fixedUpstream?: boolean } | { state: 'blocked'; reason: string } | { state: 'held' | 'remaining' }))[];
}

export function planIncidentBatch(tasks: readonly TaskRecord[], options: { selection: IncidentBatchSelection; policy?: IncidentPublicationPolicy; legacyLedger?: IncidentLegacyLedger }): Promise<IncidentBatchPlan>;
export function applyIncidentBatch(plan: IncidentBatchPlan, options: { approve: string; legacyLedger?: IncidentLegacyLedger }): Promise<IncidentBatchResult>;

export function runHiveManager(args: readonly string[], options?: Pick<import('node:child_process').SpawnOptions, 'env' | 'stdio' | 'signal'>): import('node:child_process').ChildProcess;
