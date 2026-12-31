#!/usr/bin/env bash
# verify-docker-image.sh
#
# Verifies the hive-mind Docker image has all required tools.
# Run this script inside the Docker container:
#
#   docker run --rm IMAGE bash scripts/verify-docker-image.sh
#
# This script verifies:
#   1. User setup (box user with /home/box access)
#   2. All system & development tools (from Box base image, alphabetical order)
#   3. AI-specific tools (added by hive-mind on top of Box)
#
# Exit code 0 = all checks passed; non-zero = one or more checks failed.

set -euo pipefail

# ---------------------------------------------------------------------------
# Source shell initialisation files so that user-installed tools are on PATH
# Third-party init scripts may reference unset variables, so we temporarily
# disable the unbound-variable check (set -u) while sourcing them.
# ---------------------------------------------------------------------------
export HOME=/home/box
# Add ~/.local/bin for user-installed binaries (e.g. opam installed by rocq install script)
export PATH="$HOME/.local/bin:$PATH"

# Disable -u temporarily for all third-party init scripts
set +u

[ -s "$HOME/.nvm/nvm.sh" ]           && source "$HOME/.nvm/nvm.sh"
[ -s "$HOME/.cargo/env" ]            && source "$HOME/.cargo/env"
[ -s "$HOME/.elan/env" ]             && source "$HOME/.elan/env"

export PYENV_ROOT="$HOME/.pyenv"
export PATH="$PYENV_ROOT/bin:$PATH"
if command -v pyenv &>/dev/null; then
  pyenv_path=$(pyenv init --path)
  eval "$pyenv_path"
  pyenv_shell=$(pyenv init -)
  eval "$pyenv_shell"
fi

export SDKMAN_DIR="$HOME/.sdkman"
if [ -s "$SDKMAN_DIR/bin/sdkman-init.sh" ]; then
  source "$SDKMAN_DIR/bin/sdkman-init.sh"
fi

# Source Go environment (GOPATH moved to .go/path in issue #1004)
if [ -d "$HOME/.go" ]; then
  export GOROOT="$HOME/.go"
  export GOPATH="$HOME/.go/path"
  export PATH="$GOROOT/bin:$GOPATH/bin:$PATH"
fi

# Perlbrew moved to .perl5 in issue #1004
export PERLBREW_ROOT="$HOME/.perl5"
[ -s "$PERLBREW_ROOT/etc/bashrc" ] && source "$PERLBREW_ROOT/etc/bashrc"

# Re-enable strict mode for our own code
set -u

# ---------------------------------------------------------------------------
# Helper: check a single command
# Usage: check_tool "Display Name" command [--version-flag]
# ---------------------------------------------------------------------------
check_tool() {
  local name="$1"
  local cmd="$2"
  local ver_flag="${3:---version}"
  local version_output
  echo ""
  echo "Checking ${name}..."
  if ! command -v "$cmd" &>/dev/null; then
    echo "${name} command not found in container" >&2
    return 1
  fi
  if ! version_output=$("$cmd" "$ver_flag" 2>&1); then
    printf 'ERROR: %s version check failed.\n%s\n' "$name" "$version_output" >&2
    return 1
  fi
  if [[ ! "$version_output" =~ [^[:space:]] ]]; then
    echo "ERROR: $name returned an empty version" >&2
    return 1
  fi
  printf '%s\n' "$version_output"
  echo "${name} is accessible"
}

# ---------------------------------------------------------------------------
# Step 1: Verify user setup (box user with /home/box access)
# ---------------------------------------------------------------------------
echo "=== Verifying user setup (box user with /home/box access) ==="
echo ""

CURRENT_USER=$(whoami)
echo "Current user: $CURRENT_USER"
if [ "$CURRENT_USER" != "box" ]; then
  echo "ERROR: Expected user box, got $CURRENT_USER"
  exit 1
fi

if [ "$HOME" != "/home/box" ]; then
  echo "ERROR: HOME should be /home/box, got $HOME"
  exit 1
fi

if [ ! -d /home/box ]; then
  echo "ERROR: /home/box directory does not exist"
  exit 1
fi

if [ ! -w /home/box ]; then
  echo "ERROR: /home/box is not writable by box user"
  exit 1
fi

if [ -e "$HOME/.gitconfig" ] || [ -L "$HOME/.gitconfig" ]; then
  echo "ERROR: Image ~/.gitconfig can shadow the managed XDG Git config"
  exit 1
fi

# Verify box user is in the box group
if id -nG box | grep -qw box; then
  echo "box user is in box group: OK"
else
  echo "ERROR: box user is not in the box group"
  exit 1
fi

# Verify .config directory ownership (see issue #1419)
# Root-owned .config prevents tools from creating config subdirectories at runtime
if [ -d /home/box/.config ]; then
  CONFIG_OWNER=$(stat -c '%U' /home/box/.config 2>/dev/null || stat -f '%Su' /home/box/.config 2>/dev/null)
  echo ".config directory owner: $CONFIG_OWNER"
  if [ "$CONFIG_OWNER" != "box" ]; then
    echo "ERROR: /home/box/.config is owned by $CONFIG_OWNER, expected box"
    echo "This causes EACCES errors when tools try to create config subdirectories"
    echo "See: https://github.com/link-assistant/hive-mind/issues/1419"
    exit 1
  fi
  echo ".config directory ownership: OK"
else
  echo ".config directory does not exist yet (will be created at runtime): OK"
fi

# Verify box user can create directories in .config (see issue #1419)
if mkdir -p /home/box/.config/.verify-test 2>/dev/null; then
  rmdir /home/box/.config/.verify-test 2>/dev/null
  echo ".config directory write access: OK"
else
  echo "ERROR: box user cannot create directories in /home/box/.config"
  echo "See: https://github.com/link-assistant/hive-mind/issues/1419"
  exit 1
fi

echo "User setup verification: PASSED"
echo ""

# ---------------------------------------------------------------------------
# Step 2: Verify all system & development tools (alphabetical order)
# ---------------------------------------------------------------------------
echo "=== Verifying system & development tools (from Box base) ==="
echo "Checking all tools in alphabetical order to reduce merge conflicts"

check_tool "Bun"       bun       --version
check_tool "Cargo"     cargo     --version
check_tool "Clang"     clang     --version
check_tool "Clang++"   clang++   --version
check_tool "CMake"     cmake     --version
check_tool "Deno"      deno      --version
# Check the image client without requiring a running daemon.
docker --version
check_tool "Elan"      elan      --version
check_tool "File"      file      --version
check_tool "G++"       g++       --version
check_tool "GCC"       gcc       --version
check_tool "Git"       git       --version
check_tool "GitHub CLI" gh       --version
check_tool "Go"        go        version
check_tool "Homebrew"  brew      --version
check_tool "Java"      java      -version
check_tool "jq"        jq        --version
check_tool "Lake"      lake      --version
check_tool "Lean"      lean      --version
check_tool "LLD Linker" ld.lld   --version
check_tool "LLVM"      llvm-config --version

check_tool "Make"      make      --version

check_tool "Node.js"   node      --version
check_tool "NPM"       npm       --version
check_tool "Corepack"  corepack  --version   # issue #4082: Node >= 25 ships without it
check_tool "Opam"      opam      --version

if command -v php &>/dev/null; then
  check_tool "PHP" php --version
elif [ -x /home/linuxbrew/.linuxbrew/opt/php@8.3/bin/php ]; then
  check_tool "PHP" /home/linuxbrew/.linuxbrew/opt/php@8.3/bin/php --version
  echo "PHP is installed but not in PATH (may need shell restart)"
else
  echo "PHP not found in container" >&2
  exit 1
fi

check_tool "Perl"      perl      --version

check_tool "Perlbrew"  perlbrew  --version
check_tool "Playwright" playwright --version
check_tool "Antigravity CLI" agy --version
if [ ! -d "$HOME/.gemini/antigravity-cli" ] || [ ! -w "$HOME/.gemini/antigravity-cli" ]; then
  echo "ERROR: Antigravity's session parent must exist and be writable before Docker mounts its history directories"
  exit 1
fi
agy_help=$(agy --help 2>&1)
grep -q -- '--input-format' <<< "$agy_help"
grep -q -- '--dangerously-skip-permissions' <<< "$agy_help"

echo ""
echo "Checking Playwright browsers..."
PLAYWRIGHT_CACHE="$HOME/.cache/ms-playwright"
BROWSERS_REQUIRED="chromium firefox webkit"
BROWSERS_MISSING=""

for browser in $BROWSERS_REQUIRED; do
  BROWSER_DIR=$(ls -d "${PLAYWRIGHT_CACHE}/${browser}"* 2>/dev/null | head -1 || true)
  if [ -n "$BROWSER_DIR" ] && [ -d "$BROWSER_DIR" ]; then
    echo "  $browser: OK ($(basename "$BROWSER_DIR"))"
  else
    echo "  $browser: MISSING"
    BROWSERS_MISSING="$BROWSERS_MISSING $browser"
  fi
done

# Google Chrome — in Box 2.0.1+, installed as box user to Playwright cache
# (no longer system-wide via sudo). Check cache directory, with command fallback.
ARCH=$(uname -m)
if [ "$ARCH" = "x86_64" ] || [ "$ARCH" = "amd64" ]; then
  CHROME_DIR=$(ls -d "${PLAYWRIGHT_CACHE}/chrome"* 2>/dev/null | head -1 || true)
  if [ -n "$CHROME_DIR" ] && [ -d "$CHROME_DIR" ]; then
    echo "  chrome: OK ($(basename "$CHROME_DIR"))"
  elif command -v google-chrome &>/dev/null; then
    check_tool "Google Chrome" google-chrome --version
  else
    echo "  chrome: MISSING"
    BROWSERS_MISSING="$BROWSERS_MISSING chrome"
  fi
fi

# Check optional browsers (chromium_headless_shell, ffmpeg in cache; msedge in cache or system)
for browser in chromium_headless_shell ffmpeg; do
  BROWSER_DIR=$(ls -d "${PLAYWRIGHT_CACHE}/${browser}"* 2>/dev/null | head -1 || true)
  if [ -n "$BROWSER_DIR" ] && [ -d "$BROWSER_DIR" ]; then
    echo "  $browser: OK ($(basename "$BROWSER_DIR"))"
  else
    echo "  $browser: not installed (optional)"
  fi
done

# msedge — in Box 2.0.1+, installed to Playwright cache as box user
MSEDGE_DIR=$(ls -d "${PLAYWRIGHT_CACHE}/msedge"* 2>/dev/null | head -1 || true)
if [ -n "$MSEDGE_DIR" ] && [ -d "$MSEDGE_DIR" ]; then
  echo "  msedge: OK ($(basename "$MSEDGE_DIR"))"
elif command -v microsoft-edge &>/dev/null; then
  check_tool "Microsoft Edge" microsoft-edge --version
else
  echo "  msedge: not installed (optional)"
fi

if [ -n "$BROWSERS_MISSING" ]; then
  echo "ERROR: Required Playwright browsers missing:$BROWSERS_MISSING"
  echo "The Playwright MCP server requires these browsers to function properly."
  echo "See issue #1060 for more details."
  exit 1
else
  echo "All required Playwright browsers are installed"
fi

check_tool "Python"    python    --version
check_tool "Pyenv"     pyenv     --version

echo ""
echo "Checking Rocq/Coq..."
# Source opam environment for Rocq/Coq access
# Reference: https://rocq-prover.org/docs/using-opam
set +u  # opam init scripts may reference unset variables
if [ -f "$HOME/.opam/opam-init/init.sh" ]; then
  source "$HOME/.opam/opam-init/init.sh"
fi
# Also try eval opam env for full environment setup
opam_environment=$(opam env --switch=default)
eval "$opam_environment"
set -u

# Verify Rocq installation
# Rocq 9.0+ provides: rocq (CLI tool), rocqc (compiler alias), coqc (legacy compiler)
ROCQ_VERIFIED=false
if rocq_version=$(rocq -v 2>&1); then
  printf '%s\n' "$rocq_version"
  echo "Rocq is accessible (verified with rocq -v)"
  ROCQ_VERIFIED=true
elif rocq_version=$(rocqc --version 2>&1); then
  printf '%s\n' "$rocq_version"
  echo "Rocq is accessible (verified with rocqc)"
  ROCQ_VERIFIED=true
elif rocq_version=$(coqc --version 2>&1); then
  printf '%s\n' "$rocq_version"
  echo "Coq is accessible (legacy compiler)"
  ROCQ_VERIFIED=true
fi

if [ "$ROCQ_VERIFIED" = false ]; then
  echo "Rocq/Coq verification failed: checking opam installation..."
  # Show diagnostic information
  if opam list --installed rocq-prover 2>/dev/null | grep -q rocq-prover; then
    echo "rocq-prover package is installed in opam"
    echo "Opam bin directory contents:"
    find "$HOME/.opam/default/bin/" -maxdepth 1 \( -iname '*rocq*' -o -iname '*coq*' \) -exec ls -la {} + 2>/dev/null | grep . || echo "No rocq/coq binaries found in opam bin"
    echo "Installed opam packages:"
    opam list --installed 2>/dev/null | grep -i 'rocq\|coq' || echo "No rocq/coq packages found"
  else # shell-lint: allow-nonfatal — diagnostics for the ERROR raised below.
    echo "rocq-prover package NOT installed in opam"
    echo "Available opam packages:"
    opam list 2>/dev/null | head -20 || echo "Could not list opam packages"
  fi
  echo ""
  echo "ERROR: Rocq/Coq not accessible in container"
  echo "This indicates the Rocq installation failed or binaries were not properly installed"
  echo "See issue #952 for more details: https://github.com/link-assistant/hive-mind/issues/952"
  exit 1
fi

check_tool "Rust"      rustc     --version
# SDKMAN reads optional arguments directly and probes its online service
# before dispatching commands. Its installed version only needs local files.
(
  set +u
  sdkman_healthcheck_enable=false check_tool "SDKMAN" sdk version
)

echo ""
echo "=== All system & development tools verification checks PASSED ==="

# ---------------------------------------------------------------------------
# Step 2b: Runtime freshness and single-version toolchain roots (issue #2187)
#
# The Box base ships Node.js 20 and the hive-mind layer installs the pinned
# current LTS on top. Two things must hold afterwards:
#   1. the node that is actually on PATH satisfies this package's engines floor
#      (a stale runtime is what made tasks download their own node into /tmp);
#   2. exactly ONE node version remains under ~/.nvm, so the image does not
#      carry superseded copies and `.node-bin` / `nvm use default` / a bare
#      `node` cannot disagree about which runtime is current.
# MIN_NODE_MAJOR is kept equal to `engines.node` in package.json by
# tests/test-issue-2187-runtime-versions.mjs.
# ---------------------------------------------------------------------------
echo ""
echo "=== Verifying runtime versions (issue #2187) ==="

MIN_NODE_MAJOR=24

NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
echo "Node.js on PATH: v$(node -p 'process.versions.node') (required major >= ${MIN_NODE_MAJOR})"
if [ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ]; then
  echo "ERROR: image node is older than the engines.node floor (>= ${MIN_NODE_MAJOR})"
  echo "The hive-mind layer is expected to install the pinned current Node.js (issue #2187)."
  exit 1
fi
echo "Node.js version: OK"

NVM_NODE_ROOT="$HOME/.nvm/versions/node"
if [ -d "$NVM_NODE_ROOT" ]; then
  INSTALLED_NODE_VERSIONS=$(ls -1 "$NVM_NODE_ROOT" 2>/dev/null | wc -l)
  echo "Node.js versions under ${NVM_NODE_ROOT}: ${INSTALLED_NODE_VERSIONS}"
  ls -1 "$NVM_NODE_ROOT" 2>/dev/null || true
  if [ "$INSTALLED_NODE_VERSIONS" -ne 1 ]; then
    echo "ERROR: expected exactly one installed Node.js version, found ${INSTALLED_NODE_VERSIONS}"
    echo "Superseded runtimes must be removed in the same layer that installs the new one (issue #2187)."
    exit 1
  fi
  ACTIVE_NODE_DIR=$(dirname "$(dirname "$(command -v node)")")
  if [ "$ACTIVE_NODE_DIR" != "$NVM_NODE_ROOT/$(ls -1 "$NVM_NODE_ROOT")" ] && [ "$(readlink -f "$ACTIVE_NODE_DIR")" != "$(readlink -f "$NVM_NODE_ROOT/$(ls -1 "$NVM_NODE_ROOT")")" ]; then
    echo "ERROR: node on PATH (${ACTIVE_NODE_DIR}) is not the single installed nvm version"
    exit 1
  fi
  echo "Single Node.js version: OK"
else # shell-lint: allow-nonfatal — a non-nvm node layout is not a failure here.
  echo "WARNING: ${NVM_NODE_ROOT} not found; skipping single-version check"
fi

echo "Bun on PATH: $(bun --version)"

echo ""
echo "=== Runtime version verification checks PASSED ==="


# ---------------------------------------------------------------------------
# Step 3: Verify AI-specific tools (added by hive-mind on top of Box)
# ---------------------------------------------------------------------------
echo ""
echo "=== Verifying AI-specific tools (hive-mind additions) ==="

check_tool "Formal AI" formal-ai --version
echo "Checking Formal AI attachment OCR language data..."
ocr_languages=$(tesseract --list-langs)
grep -Fxq eng <<< "$ocr_languages"
grep -Fxq rus <<< "$ocr_languages"

# Global bun packages
if bun pm ls -g &>/dev/null; then
  echo "Bun global packages accessible"
  bun pm ls -g 2>/dev/null | head -20 || true
else # shell-lint: allow-nonfatal — informational; no bun global package is required.
  echo "WARNING: Could not list bun global packages"
fi

echo ""
echo "Checking Hive Mind deployment and maintenance commands..."
manager_version=$(hive-manager --version)
hive_version=$(hive --version)
[[ "$manager_version" =~ [^[:space:]] && "$manager_version" == "$hive_version" ]]
hive-manager --help
hive-manager deploy --help
hive-manager auth --help
hive-manager deploy auth --help
hive-manager configure-claude --settings-path /home/box/.claude/settings.json --verify
test "${CLAUDE_CODE_PROMPT_CACHE_TTL:-}" = '1h'
test "${CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL:-}" = '1h'

echo "Checking the installed stock-runtime baseline..."
node "$(dirname "$(dirname "$(readlink -f "$(command -v hive)")")")/verify-agent-runtime.mjs"

echo ""
echo "Checking Playwright MCP registration in Claude and Codex..."

PLAYWRIGHT_MCP_UNAVAILABLE_RE='pending|disabled|failed|error|disconnected|not[-_[:space:]]+connected|unavailable|timed[-_[:space:]]+out|(^|[^[:alnum:]_-])timeout($|[^[:alnum:]_-])|enabled[[:space:]]*[:=]?[[:space:]]*false'
PLAYWRIGHT_MCP_CONNECTED_RE='connected|enabled'

verify_playwright_mcp_registration() {
  local tool_name="$1"
  local command_name="$2"
  local output rows
  if ! output=$("$command_name" mcp list 2>&1); then
    printf 'ERROR: %s MCP list failed.\n%s\n' "$tool_name" "$output" >&2
    return 1
  fi
  rows=$(grep -i 'playwright' <<< "$output" || true)

  if [ -z "$rows" ]; then
    echo "ERROR: ${tool_name} Playwright MCP registration missing"
    echo "$output"
    echo "This image is expected to preconfigure Playwright MCP for ${tool_name} during build."
    return 1
  fi

  if grep -Eiq "$PLAYWRIGHT_MCP_UNAVAILABLE_RE" <<< "$rows"; then
    echo "ERROR: ${tool_name} Playwright MCP registration is present but unavailable"
    echo "$rows"
    return 1
  fi

  if ! grep -Eiq "$PLAYWRIGHT_MCP_CONNECTED_RE" <<< "$rows"; then
    echo "ERROR: ${tool_name} Playwright MCP registration did not report a connected/enabled state"
    echo "$rows"
    return 1
  fi

  echo "${tool_name} Playwright MCP registration: OK"
}

echo ""
echo "Checking Playwright CLI fallback..."
playwright --version
echo "Playwright CLI fallback: OK"

echo ""
echo "Checking Playwright MCP package fallback..."
if npx --no-install @playwright/mcp --help >/tmp/playwright-mcp-help.txt 2>&1; then
  if grep -q -- '--headless' /tmp/playwright-mcp-help.txt; then
    echo "Playwright MCP package fallback: OK"
  else
    echo "ERROR: @playwright/mcp --help did not expose expected server options"
    cat /tmp/playwright-mcp-help.txt
    exit 1
  fi
else
  echo "ERROR: @playwright/mcp package is not available via npx --no-install"
  cat /tmp/playwright-mcp-help.txt 2>/dev/null || true
  exit 1
fi
rm -f /tmp/playwright-mcp-help.txt

verify_playwright_mcp_registration "Claude" claude
if ! verify_playwright_mcp_registration "Codex" codex; then
  echo "If this happens only in a runtime container with mounted /home/box/.codex, the mount may be overriding the image-baked Codex config."
  exit 1
fi

echo ""
echo "=== All hive-mind Docker image verification checks PASSED ==="
