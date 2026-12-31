/** Codex `-c` overrides that keep the remote plugin catalog from re-syncing. */
export const CODEX_REMOTE_PLUGIN_DISABLE_ARGS = Object.freeze(['-c', 'features.remote_plugin=false']);

/**
 * Issue #3785: `remote_plugin = false` alone is not a quiet baseline. Codex
 * 0.164+ (`maybe_start_curated_repo_sync_for_config`) starts the local curated
 * git sync exactly when plugins are enabled and the remote catalog is *not*
 * active, cloning the whole curated marketplace (hundreds of SKILL.md files)
 * into `CODEX_HOME/.tmp/plugins` on every model start. Only
 * `features.plugins = false` prevents that; task scopes that selected plugins
 * re-enable it inside their private CODEX_HOME.
 */
export const CODEX_PLUGIN_SYNC_DISABLE_ARGS = Object.freeze(['-c', 'features.plugins=false']);

/**
 * Issue #3785: `features.apps` is a stable, default-on Codex feature that adds
 * the hosted ChatGPT connectors MCP server (`codex_apps`, POST
 * chatgpt.com/backend-api/ps/mcp) to every start, so an operator account's
 * connectors would reach tasks (the #2247 leak) despite the Playwright-only
 * baseline. Only a task scope that selected plugins re-enables it privately.
 */
export const CODEX_HOSTED_APPS_DISABLE_ARGS = Object.freeze(['-c', 'features.apps=false']);
