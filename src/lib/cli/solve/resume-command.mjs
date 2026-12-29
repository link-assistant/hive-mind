#!/usr/bin/env node

/**
 * Build a solve.mjs resume command for tools that do not have a first-party interactive
 * resume CLI flow like Claude Code. This keeps the invocation within hive-mind so the
 * original tool selection and working directory can be preserved.
 *
 * Lives in its own module (not lib/github/solve/results.mjs) so it can be imported from
 * lib/agents/tools/claude.mjs / lib/agents/tools/codex.mjs / lib/agents/tools/gemini.mjs without creating a circular import.
 * See issue #942.
 *
 * @param {Object} options
 * @param {string} options.issueUrl - The issue URL passed to solve.mjs
 * @param {string} options.sessionId - The session ID to resume
 * @param {string|null} [options.tool] - Tool name (codex, opencode, agent, gemini)
 * @param {string|null} [options.model] - Model name to preserve
 * @param {string|null} [options.fallbackModel] - Explicit fallback model to preserve
 * @param {string|null} [options.tempDir] - Working directory to preserve
 * @param {string[]} [options.extraArgs] - Every other original solve option to replay (issue #3190)
 * @param {string} [options.nodePath] - Node binary path
 * @param {string} [options.scriptPath] - solve.mjs path
 * @returns {string}
 */
export const buildSolveResumeCommand = ({ issueUrl, sessionId, tool = null, model = null, fallbackModel = null, tempDir = null, extraArgs = [], nodePath = process.argv[0], scriptPath = process.argv[1] }) => {
  const shellQuote = value => `"${String(value).replace(/[\\"$`]/g, '\\$&')}"`;
  const args = [shellQuote(scriptPath), shellQuote(issueUrl), '--resume', shellQuote(sessionId)];
  if (tool && tool !== 'claude') args.push('--tool', shellQuote(tool));
  if (model) args.push('--model', shellQuote(model));
  if (fallbackModel) args.push('--fallback-model', shellQuote(fallbackModel));
  if (tempDir) args.push('--working-directory', shellQuote(tempDir));
  // Issue #3190: without the user's other options (--auto-merge, --think, ...) a
  // manual resume would silently run with different settings.
  for (const arg of Array.isArray(extraArgs) ? extraArgs : []) args.push(/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : shellQuote(arg));
  return `${shellQuote(nodePath)} ${args.join(' ')}`;
};

// Prefer the normalized target, including a PR selected in repository mode.
export const resumeTarget = argv => argv?._solveTarget || argv?.['issue-url'] || argv?._?.[0] || argv?.url;

export function resumeForTool(argv, sessionId, tempDir, tool) {
  const issueUrl = resumeTarget(argv);
  return issueUrl && sessionId ? buildSolveResumeCommand({ issueUrl, sessionId, tempDir, tool, model: argv.model, fallbackModel: argv.fallbackModel, extraArgs: argv._solveResumeExtraArgs }) : null;
}
