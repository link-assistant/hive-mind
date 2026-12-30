#!/usr/bin/env bash
# Install the current build baselines outside the working installation. No inference.
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
codex_version=$(sed -n 's/^ARG CODEX_CLI_VERSION=//p' Dockerfile)
claude_version=$(sed -n 's/^ARG CLAUDE_CODE_VERSION=//p' Dockerfile)
for version in "$codex_version" "$claude_version"; do
  if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo 'Expected exactly one pinned version for each runtime in Dockerfile' >&2
    exit 1
  fi
done

node scripts/npm-install-with-retry.mjs install --prefix "$work/codex" --no-audit --no-fund "@openai/codex@$codex_version"
mkdir -p "$work/claude" "$work/config"
curl --fail --silent --show-error --location --retry 3 --retry-all-errors --max-time 45 https://claude.ai/install.sh -o "$work/install-claude.sh"
HOME="$work/claude" DISABLE_AUTOUPDATER=1 bash "$work/install-claude.sh" "$claude_version"
test "$("$work/claude/.local/bin/claude" --version)" = "$claude_version (Claude Code)"
test "$("$work/codex/node_modules/.bin/codex" --version)" = "codex-cli $codex_version"

CODEX_HOME="$work/config" CODEX_PATH="$work/codex/node_modules/.bin/codex" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { getInstalledCodexModels, resolveRuntimeDefaultModel, validateRuntimeModelName } from './src/models/index.mjs';
import { resolveClaudeModelForExecution } from './src/lib/agents/claude/runtime/model-utils.mjs';

const available = await getInstalledCodexModels();
assert.ok(available?.length, 'the current Codex install has a nonempty local catalogue');
const selected = await resolveRuntimeDefaultModel('codex');
assert.ok(available.includes(selected) && selected.endsWith('-astra'), 'the default is an installed Astra model');
const dashed = selected.replace(/\.(?=\d)/g, '-');
assert.equal((await validateRuntimeModelName(dashed, 'codex', { availableModels: available })).mappedModel, selected);
assert.equal(await resolveClaudeModelForExecution('opus'), 'opus');
const routedModels = ['openai/gpt-99.10-sol', 'anthropic/claude-opus-99-2'];
assert.equal(await resolveRuntimeDefaultModel('codex', { useRouter: true, availableCodexModels: routedModels }), routedModels[0]);
assert.equal(await resolveClaudeModelForExecution('opus', { useRouter: true, availableModels: routedModels }), routedModels[1]);
console.log('Current upstream runtimes, local Astra discovery and routed rolling aliases verified.');
JS
