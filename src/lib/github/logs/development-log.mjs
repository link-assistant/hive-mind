import { isSessionFileId } from '../../sessions/log-path.mjs';
import { reservePublication } from './retention.mjs';
import { preparePublication, verifyPublicationCommit } from './publication-policy.mjs';
import { diagnoseFailure } from '../../runtime/errors/diagnosis.mjs';
import { isRecoveryWorkspaceBlocked } from '../../../recovery/workspace.mjs';
import { promptText } from '../../prompts/prompt-text.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sanitizeForPublication } from '../../logging/sanitize/token-sanitization.mjs';
import { findResidualCredentialBlock } from '../../logging/sanitize-stream.mjs';
import { sanitizeLogFileToFileBounded } from '../../logging/sanitize-worker.mjs';
import { QUIET_PROBE, quietProbe } from '../../runtime/quiet-probe.mjs'; // issue #4221: keep read-only probe answers out of the attached log

const sanitizePathSegment = (value, fallback) => {
  const raw = value === null || value === undefined || value === '' ? fallback : String(value);
  const sanitized = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return sanitized && sanitized !== '.' && sanitized !== '..' ? sanitized : fallback;
};

const stripDotSlash = value => value.replace(/^\.\//, '');
const toPosixPath = value => value.split(path.sep).join('/');
const addDotSlash = value => (value.startsWith('./') ? value : `./${value}`);

const safeFileName = value => sanitizePathSegment(value, 'session');

export const buildDevelopmentLogDirectory = ({ issueNumber, prNumber }) => {
  const issueSegment = sanitizePathSegment(issueNumber, 'unknown');
  const prSegment = sanitizePathSegment(prNumber, 'pending');
  return `./dev/log/issues/${issueSegment}/pulls/${prSegment}`;
};

export const buildCaseStudyDirectory = ({ issueNumber }) => {
  const issueSegment = sanitizePathSegment(issueNumber, 'unknown');
  return `./docs/case-studies/issue-${issueSegment}`;
};

// Normalize a GitHub issue type (or label) into one of the buckets the
// development-log prompt distinguishes. Bug issues get the stronger
// "download all logs" wording; everything else (feature, task, or an
// unspecified/unknown type) gets the universal data-collection wording.
export const isBugIssueType = issueType => {
  if (issueType === null || issueType === undefined) return false;
  const normalized = String(issueType).trim().toLowerCase();
  if (!normalized) return false;
  return normalized === 'bug' || normalized === 'bugs' || normalized.includes('bug') || normalized === 'defect';
};

// True when the run requested the development log via --development-log
// (yargs exposes both the camelCase and kebab-case keys).
export const isDevelopmentLogEnabled = argv => argv?.developmentLog === true || argv?.['development-log'] === true;

export const isIssueTypeAwarePromptEnabled = argv => isDevelopmentLogEnabled(argv) || argv?.deepAnalysis === true || argv?.['deep-analysis'] === true;

export const buildDevelopmentLogPrompt = ({ argv, issueNumber, prNumber, issueType }) => {
  if (!(argv?.developmentLog || argv?.['development-log'])) return '';

  const developmentLogDirectory = buildDevelopmentLogDirectory({ issueNumber, prNumber });
  // Automatic support for issue types: when the issue type is "bug" the
  // instruction asks to download all logs as well; for feature/task issues, or
  // when no issue type is selected, the universal data-collection wording is used.
  const resolvedIssueType = issueType ?? argv?.issueType ?? null;
  const collectionInstruction = isBugIssueType(resolvedIssueType) ? promptText('prompt.templates.development-log.buildDevelopmentLogPrompt.text1', { developmentLogDirectory: String(developmentLogDirectory) }) : promptText('prompt.templates.development-log.buildDevelopmentLogPrompt.text2', { developmentLogDirectory: String(developmentLogDirectory) });

  return `\n${collectionInstruction}\n`;
};

// Fetch the GitHub issue type (e.g. "Bug", "Feature", "Task") for an issue.
// Returns null when the type cannot be determined (no type selected, command
// failure, or non-issue targets). Accepts an injectable command runner so the
// behavior can be unit tested without hitting the network.
export const fetchIssueType = async ({ owner, repo, issueNumber, $, log }) => {
  if (!owner || !repo || !issueNumber || typeof $ !== 'function') return null;
  try {
    const result = await quietProbe($)`gh issue view ${issueNumber} --repo ${owner}/${repo} --json issueType`;
    if (result?.code && result.code !== 0) return null;
    const stdout = result?.stdout?.toString?.() ?? String(result?.stdout ?? '');
    if (!stdout.trim()) return null;
    const parsed = JSON.parse(stdout);
    const name = parsed?.issueType?.name;
    return name ? String(name) : null;
  } catch (error) {
    await log?.(`ℹ️  Could not determine issue type: ${error.message}`, { verbose: true });
    return null;
  }
};

const regularLog = async filePath => {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile()) throw new Error('Expected a regular development-log source');
  return stat;
};

const fileExists = async filePath => {
  try {
    await regularLog(filePath);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
};

const writePrivatePublicationFile = async (destinationPath, content) => {
  const sanitized = await sanitizeForPublication(content);
  await fs.rm(destinationPath, { force: true });
  await fs.writeFile(destinationPath, sanitized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
};

// Issue #2189: `sanitizeLogFileToFileBounded` creates its destination exclusively
// (`wx`) so a pre-planted symlink cannot be followed. Collection may run more
// than once for the same session directory, so drop a previous artifact first —
// unlink-then-O_EXCL keeps the symlink guarantee that a plain truncate loses.
const sanitizeIntoPublicationFile = async ({ sourcePath, destinationPath, startByte = 0, endByte = null }) => {
  await fs.rm(destinationPath, { force: true });
  return sanitizeLogFileToFileBounded({ sourcePath, destPath: destinationPath, startByte, endByte });
};

const copyIfExists = async ({ sourcePath, destinationPath }) => {
  if (!(await fileExists(sourcePath))) return false;
  // Raw local audit sources remain available to the operator but must not be
  // group/world-readable. Only the sanitized copy enters the repository.
  await fs.chmod(sourcePath, 0o600);
  // Issue #2189: transcripts are as large as the run that produced them (the
  // captured incident had a 134 MB one). Sanitize source → destination block by
  // block instead of holding the file, its sanitized twin and the sanitizer's
  // own working copy in the heap at once.
  await sanitizeIntoPublicationFile({ sourcePath, destinationPath });
  return true;
};

const getClaudeSessionFile = ({ repositoryPath, sessionId, homeDir }) => {
  if (!repositoryPath || !sessionId || !homeDir) return null;
  const projectDirName = repositoryPath.replace(/\//g, '-');
  return path.join(homeDir, '.claude', 'projects', projectDirName, `${sessionId}.jsonl`);
};

// Codex CLI stores its transcript ("rollout") under
// ~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<sessionId>.jsonl. The date
// path and timestamp are not derivable from the sessionId, so locate the file
// by recursively matching the sessionId suffix instead.
const findCodexSessionFile = async ({ sessionId, homeDir }) => {
  if (!sessionId || !homeDir) return null;
  const sessionsRoot = path.join(homeDir, '.codex', 'sessions');
  try {
    const entries = await fs.readdir(sessionsRoot, { recursive: true });
    const match = entries.find(entry => typeof entry === 'string' && entry.includes('rollout-') && entry.endsWith(`-${sessionId}.jsonl`));
    return match ? path.join(sessionsRoot, match) : null;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
};

// Copy a byte range of the solve log into the session directory.
// Issue #2090: each session stores only the slice of the process log that was
// produced while that session was running, so the union of all session
// directories is the complete log instead of N truncated copies of the same
// prefix. Returns the byte offset right after the copied slice.
const copyLogSlice = async ({ logFile, destinationPath, logStartByte = 0 }) => {
  const stat = await regularLog(logFile);
  await fs.chmod(logFile, 0o600);
  // The log was rotated/truncated since the previous collection: copy it whole.
  const start = Number.isFinite(logStartByte) && logStartByte > 0 && logStartByte <= stat.size ? logStartByte : 0;
  if (stat.size === 0 || start >= stat.size) {
    await writePrivatePublicationFile(destinationPath, '');
    return { logStartByte: start, logEndByte: stat.size };
  }
  await sanitizeIntoPublicationFile({ sourcePath: logFile, destinationPath, startByte: start, endByte: stat.size });
  return { logStartByte: start, logEndByte: stat.size };
};

const copyKnownSessionFiles = async ({ repositoryPath, sessionDirectory, sessionRelativeDirectory, logFile, sessionId, tool, homeDir }) => {
  if (!sessionId) return [];

  const candidates = [];
  const logDirectory = logFile ? path.dirname(logFile) : null;

  if (logDirectory) {
    candidates.push({
      sourcePath: path.join(logDirectory, `${sessionId}.log`),
      destinationName: `${tool || 'tool'}-${sessionId}.log`,
    });
  }

  if (tool === 'claude') {
    const claudeSessionFile = getClaudeSessionFile({ repositoryPath, sessionId, homeDir });
    if (claudeSessionFile) {
      candidates.push({
        sourcePath: claudeSessionFile,
        destinationName: `claude-${sessionId}.jsonl`,
      });
    }
  }

  if (tool === 'codex') {
    const codexSessionFile = await findCodexSessionFile({ sessionId, homeDir });
    if (codexSessionFile) {
      candidates.push({
        sourcePath: codexSessionFile,
        destinationName: `codex-${sessionId}.jsonl`,
      });
    }
  }

  const copied = [];
  const seenSources = new Set();
  // Issue #2090: when the tool renamed the running solve log to
  // `<sessionId>.log`, this candidate resolves to the very log file that is
  // already copied as solve.log — copying it again duplicated megabytes per
  // session (PR link-assistant/formal-ai#809 stored two byte-identical 7 MB
  // files). Skip it instead.
  const resolvedLogFile = logFile ? path.resolve(logFile) : null;
  for (const candidate of candidates) {
    if (!candidate.sourcePath || seenSources.has(candidate.sourcePath)) continue;
    seenSources.add(candidate.sourcePath);
    if (resolvedLogFile && path.resolve(candidate.sourcePath) === resolvedLogFile) continue;

    const relativePath = `${sessionRelativeDirectory}/${safeFileName(candidate.destinationName)}`;
    const copiedPath = path.join(sessionDirectory, safeFileName(candidate.destinationName));
    if (await copyIfExists({ sourcePath: candidate.sourcePath, destinationPath: copiedPath })) {
      copied.push(addDotSlash(toPosixPath(relativePath)));
    }
  }

  return copied;
};

const ensureSessionDirectory = async (root, relative) => {
  await fs.mkdir(root, { recursive: true });
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('Expected a regular development-log root');
  let sessionDirectory = root;
  for (const segment of relative.split('/')) {
    sessionDirectory = path.join(sessionDirectory, segment);
    await fs.mkdir(sessionDirectory).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await fs.lstat(sessionDirectory)).isDirectory()) {
      throw new Error(`Expected a regular directory in development-log session path ${relative}`);
    }
  }
  return sessionDirectory;
};

export const writeDevelopmentLogArtifacts = async ({ repositoryPath, artifactRoot = repositoryPath, logFile, issueNumber, prNumber, tool, sessionId, branchName, rawCommand, logStartByte = 0, now = new Date(), homeDir = os.homedir() }) => {
  if (sessionId != null && sessionId !== '' && !isSessionFileId(sessionId)) throw new Error('Invalid development-log session ID');
  if (!repositoryPath) {
    throw new Error('repositoryPath is required to write development-log artifacts');
  }

  const developmentLogDirectory = buildDevelopmentLogDirectory({ issueNumber, prNumber });
  const caseStudyDirectory = buildCaseStudyDirectory({ issueNumber });
  const relativeDirectory = stripDotSlash(developmentLogDirectory);
  const timestamp = now.toISOString().replace(/[:.]/g, '-');
  const sessionDirectoryName = safeFileName(sessionId || `run-${timestamp}`);
  const sessionRelativeDirectory = `${relativeDirectory}/sessions/${sessionDirectoryName}`;
  const sessionDirectory = await ensureSessionDirectory(artifactRoot, sessionRelativeDirectory);

  let copiedLogRelativePath = null;
  let logSlice = { logStartByte: 0, logEndByte: 0 };
  if (logFile) {
    copiedLogRelativePath = `${sessionRelativeDirectory}/solve.log`;
    logSlice = await copyLogSlice({
      logFile,
      destinationPath: path.join(artifactRoot, copiedLogRelativePath),
      logStartByte,
    });
  }

  const sessionFiles = await copyKnownSessionFiles({
    repositoryPath,
    sessionDirectory,
    sessionRelativeDirectory,
    logFile,
    sessionId,
    tool,
    homeDir,
  });

  const metadataRelativePath = `${sessionRelativeDirectory}/metadata.json`;
  const metadata = {
    // v3 (issue #2090): one directory per tool session, `solve.log` holds only
    // this session's slice of the process log (see solveLogRange).
    schemaVersion: 3,
    collectedAt: now.toISOString(),
    issueNumber: issueNumber ?? null,
    prNumber: prNumber ?? null,
    branchName: branchName || null,
    tool: tool || null,
    sessionId: sessionId || null,
    rawCommand: rawCommand || null,
    developmentLogDirectory,
    caseStudyDirectory,
    artifacts: {
      solveLog: copiedLogRelativePath ? addDotSlash(toPosixPath(copiedLogRelativePath)) : null,
      solveLogRange: copiedLogRelativePath ? { startByte: logSlice.logStartByte, endByte: logSlice.logEndByte } : null,
      sessionFiles,
    },
  };

  await writePrivatePublicationFile(path.join(artifactRoot, metadataRelativePath), `${JSON.stringify(metadata, null, 2)}\n`);

  return {
    developmentLogDirectory,
    caseStudyDirectory,
    relativeDirectory,
    sessionRelativeDirectory,
    copiedLogRelativePath: copiedLogRelativePath ? toPosixPath(copiedLogRelativePath) : null,
    metadataRelativePath: toPosixPath(metadataRelativePath),
    sessionFiles,
    logStartByte: logSlice.logStartByte,
    logEndByte: logSlice.logEndByte,
  };
};

export const verifyDevelopmentLogFile = async (filePath, displayPath = filePath) => {
  const residual = await findResidualCredentialBlock(filePath);
  if (residual) {
    throw new Error(`Development-log publication rescan found residual credential material in ${displayPath}:${residual.line} (rule ${residual.ruleId}).`);
  }
};

// Restore only this publication's files on failure (#2135, #4195). A retry
// can extend an already committed session and must preserve its prior files.
export const discardUnpublishedDevelopmentLog = async ({ repositoryPath, sessionRelativeDirectory, sessionPrepared = false, publicationPaths = [], installedFiles = [], $, log }) => {
  if (!repositoryPath || !sessionRelativeDirectory) {
    return { discarded: false, reason: 'nothing-to-discard' };
  }

  const secondary = [];
  if ($ && publicationPaths.length) {
    try {
      const result = await $({ cwd: repositoryPath })`git reset -q -- ${publicationPaths}`;
      if (result.code !== 0) secondary.push(diagnoseFailure('Development log unstage', result));
    } catch (error) {
      secondary.push(diagnoseFailure('Development log unstage', error));
    }
  }

  try {
    for (const { destination, previous, installed } of installedFiles) {
      if (previous) await fs.rename(previous, destination);
      else if (installed) await fs.rm(destination, { force: true });
    }
    if (sessionPrepared) {
      await fs.rmdir(path.join(repositoryPath, sessionRelativeDirectory)).catch(error => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
      });
    }
  } catch (error) {
    secondary.push(diagnoseFailure('Development log restoration', error));
    for (const cause of secondary) await log?.(cause.message, { level: 'warning' });
    return { discarded: false, reason: 'unremovable', secondary };
  }
  if (secondary.length) {
    for (const cause of secondary) await log?.(cause.message, { level: 'warning' });
    return { discarded: false, reason: 'still-staged', secondary };
  }

  await log?.(`🧹 Discarded unpublished development log artifacts in ${sessionRelativeDirectory}`);
  return { discarded: true };
};

export const collectAndCommitDevelopmentLogArtifacts = async ({ enabled, attachment = false, repositoryPath, logFile, issueNumber, prNumber, tool, sessionId, branchName, rawCommand, logStartByte = 0, $, log }) => {
  if (!enabled) {
    return { skipped: 'disabled' };
  }
  if (isRecoveryWorkspaceBlocked(repositoryPath)) return { skipped: 'recovery-blocked' };

  if (!repositoryPath) {
    await log?.('⚠️  Development log requested but no repository path is available', { level: 'warning' });
    return { skipped: 'missing-repository-path' };
  }

  // Issue #2048: verbose trace so the commit timing (relative to PR readiness signals) is diagnosable from logs.
  await log?.(`🔍 Development log finalize: issue #${issueNumber ?? '?'}, PR #${prNumber ?? 'pending'}, branch ${branchName ?? 'none'}, session ${sessionId ?? 'none'}, log slice from byte ${logStartByte}`, { verbose: true });

  let artifacts = null;
  let artifactRoot;
  let publicationPaths = [];
  let hashes;
  let reservation;
  let verifying = false;
  const installedFiles = [];
  let sessionPrepared = false;
  let stagingAttempted = false;
  let committed = false;
  let keepPreparation = false;
  const discardArtifacts = async () => {
    const cleanup = await discardUnpublishedDevelopmentLog({
      repositoryPath,
      sessionRelativeDirectory: artifacts?.sessionRelativeDirectory,
      sessionPrepared,
      publicationPaths,
      installedFiles,
      $: stagingAttempted ? $ : null,
      log,
    });
    keepPreparation = cleanup.reason === 'unremovable';
    return cleanup;
  };

  const rejected = async (stage, failure) => {
    const diagnosis = diagnoseFailure(stage, failure);
    await log?.(diagnosis.message, { level: 'warning' });
    const cleanup = await discardArtifacts();
    diagnosis.secondary.push(...(cleanup.secondary || []));
    return { ...artifacts, committed: false, pushed: false, discarded: cleanup.discarded, diagnosis };
  };
  try {
    artifactRoot = await fs.mkdtemp(path.join(repositoryPath, '.development-log-'));
    artifacts = await writeDevelopmentLogArtifacts({
      repositoryPath,
      artifactRoot,
      logFile,
      issueNumber,
      prNumber,
      tool,
      sessionId,
      branchName,
      rawCommand,
      logStartByte,
    });

    // Verify only the UTF-8 files produced by this invocation. The PR log root
    // can contain existing binary evidence and ignored archives (#4188, #4195).
    publicationPaths = [artifacts.metadataRelativePath, artifacts.copiedLogRelativePath, ...artifacts.sessionFiles.map(stripDotSlash)].filter(Boolean);
    for (const relativePath of publicationPaths) {
      await verifyDevelopmentLogFile(path.join(artifactRoot, relativePath), relativePath);
    }

    await ensureSessionDirectory(repositoryPath, artifacts.sessionRelativeDirectory);
    sessionPrepared = true;
    if ($) {
      publicationPaths = await preparePublication(repositoryPath, $({ ...QUIET_PROBE, cwd: repositoryPath, signal: AbortSignal.timeout(30000) }), artifactRoot, artifacts, { attachment });
      if (!publicationPaths.length) {
        await log?.('Development log skipped by target ignore policy');
        await discardArtifacts();
        if (artifacts.retainedAttachment) await log?.('The sanitized attachment is pinned locally at ' + artifacts.retainedAttachment.ref + '. Keep the workspace pending verified retrieval.', { level: 'warning' });
        return { skipped: 'ignored', committed: false, pushed: false };
      }
      for (const warning of artifacts.hookWarnings || []) await log?.(warning.message, { level: 'warning' });
      await verifyDevelopmentLogFile(path.join(artifactRoot, artifacts.metadataRelativePath), artifacts.metadataRelativePath);
      reservation = await reservePublication($({ ...QUIET_PROBE, cwd: repositoryPath, signal: AbortSignal.timeout(30000) }));
      const files = publicationPaths.map(file => path.join(artifactRoot, file));
      hashes = await $({ ...QUIET_PROBE, cwd: repositoryPath, signal: AbortSignal.timeout(30000) })`git hash-object --no-filters -- ${files}`;
      if (hashes.code !== 0) return await rejected('Development log fingerprinting', hashes);
      if (artifacts.omitted.length) await log?.('Development log evidence pending retrieval. Keep the workspace and verify the manifest objects before cleanup.', { level: 'warning' });
    }

    for (const relativePath of publicationPaths) {
      const destination = path.join(repositoryPath, relativePath);
      const previous = path.join(artifactRoot, `previous-${path.basename(relativePath)}`);
      const file = { destination, previous: null, installed: false };
      installedFiles.push(file);
      const existing = await fs.lstat(destination).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (existing) {
        if (!existing.isFile()) throw new Error(`Expected a regular development-log file at ${relativePath}`);
        await fs.rename(destination, previous);
        file.previous = previous;
      }
      await fs.rename(path.join(artifactRoot, relativePath), destination);
      file.installed = true;
    }

    await log?.(`🧾 Development log artifacts written to ${artifacts.sessionRelativeDirectory} (log bytes ${artifacts.logStartByte}-${artifacts.logEndByte})`, { verbose: true });
    await log?.(`🧾 Development log artifacts written to ${artifacts.developmentLogDirectory}`);

    if (!$) return { ...artifacts, committed: false, pushed: false };

    stagingAttempted = true;
    const addResult = await $({ cwd: repositoryPath })`git add -- ${publicationPaths}`;
    if (addResult.code !== 0) return await rejected('Development log staging', addResult);

    const diffResult = await $({ cwd: repositoryPath })`git diff --cached --quiet -- ${publicationPaths}`;
    if (diffResult.code === 0 && !diffResult.signal && !diffResult.killed && !diffResult.error) {
      const git = $({ ...QUIET_PROBE, cwd: repositoryPath, signal: AbortSignal.timeout(30000) });
      const ref = 'refs/heads/' + branchName;
      const target = branchName ? await git`git ls-remote --exit-code --refs origin ${ref}` : await git`git rev-parse HEAD`;
      const [sha, remoteRef, ...extra] = String(target.stdout).trim().split('\t');
      if (target.code !== 0 || target.error || target.signal || target.killed || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || extra.length || (branchName && remoteRef !== ref)) return await rejected('Development log existing publication verification', target);
      await verifyPublicationCommit(git, sha, publicationPaths, hashes, { existing: true });
      await log?.('ℹ️  Development log artifacts already committed and verified');
      return { ...artifacts, committed: false, pushed: false, alreadyPublished: true };
    }
    if (diffResult.code !== 1) return await rejected('Development log staged comparison', diffResult);

    const checked = await $({ ...QUIET_PROBE, cwd: repositoryPath, signal: AbortSignal.timeout(30000) })`git diff --cached --check -- ${publicationPaths}`;
    if (checked.code !== 0) return await rejected('Development log staged whitespace validation', checked);
    const commitMessage = prNumber ? `Add development log for issue #${issueNumber} PR #${prNumber}` : `Add development log for issue #${issueNumber}`;
    verifying = true;
    const commitResult = await $({ cwd: repositoryPath })`git commit -m ${commitMessage} -- ${publicationPaths}`;
    if (commitResult.code !== 0) {
      verifying = false;
      return await rejected('Development log commit', commitResult);
    }

    // Preserve the files if later logging or pushing fails after the commit.
    installedFiles.length = 0;
    sessionPrepared = false;
    stagingAttempted = false;
    committed = true;
    const git = $({ ...QUIET_PROBE, cwd: repositoryPath, signal: AbortSignal.timeout(30000) });
    const head = await git`git rev-parse HEAD`;
    const sha = head.stdout?.toString().trim() || '';
    if (head.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error('Cannot verify the development log commit. Push skipped.');
    await verifyPublicationCommit(git, sha, publicationPaths, hashes);
    verifying = false;
    await log?.('✅ Development log committed');

    if (!branchName) {
      await log?.('ℹ️  Development log committed locally; no branch name available for push');
      return { ...artifacts, committed: true, pushed: false };
    }
    const ref = 'refs/heads/' + branchName;
    const branch = await git`git symbolic-ref HEAD`;
    if (branch.code !== 0 || String(branch.stdout).trim() !== ref) {
      await log?.('Development log committed locally. Could not verify the checked-out branch. Push skipped.', { level: 'warning' });
      return { ...artifacts, committed, pushed: false };
    }
    const push = await git`git push origin ${sha + ':' + ref}`;
    // A lost transport reply can still mean the remote accepted the commit.
    const remote = await git`git ls-remote --exit-code --refs origin ${ref}`;
    const pushed = remote.code === 0 && !remote.error && !remote.signal && !remote.killed && String(remote.stdout).trim() === sha + '\t' + ref;
    if (!pushed) {
      const diagnosis = diagnoseFailure('Development log remote verification', push.code !== 0 ? push : remote.code !== 0 ? remote : 'Remote branch has a different head');
      await log?.('⚠️  ' + diagnosis.message, { level: 'warning' });
      return { ...artifacts, committed, commitSha: sha, pushed: false, diagnosis };
    }
    await log?.('✅ Development log pushed and verified');
    return { ...artifacts, committed, commitSha: sha, pushed: true };
  } catch (error) {
    const diagnosis = diagnoseFailure(committed ? 'Development log push' : 'Development log collection', error);
    await log?.('⚠️  ' + diagnosis.message, { level: 'warning' });
    if (committed) return { ...artifacts, committed, pushed: false, diagnosis };
    const cleanup = await discardArtifacts();
    diagnosis.secondary.push(...(cleanup.secondary || []));
    return { skipped: 'error', error, diagnosis, discarded: cleanup.discarded };
  } finally {
    if (reservation && !verifying) await fs.rmdir(reservation).catch(error => log?.(diagnoseFailure('Development log verification cleanup', error).message, { level: 'warning' }));
    if (artifactRoot && !keepPreparation) await fs.rm(artifactRoot, { recursive: true, force: true }).catch(error => log?.(diagnoseFailure('Temporary artifact cleanup', error).message, { level: 'warning' }));
  }
};
