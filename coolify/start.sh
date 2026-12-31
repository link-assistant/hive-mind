#!/bin/bash
set -e
BOX_HOME=/home/box

echo "========================================"
echo "Hive-Mind Container"
echo "========================================"

# Fix permissions and git config issues (runs as root)
echo "Fixing permissions and git configuration..."

# Remove .gitconfig if it's a directory and create proper git config
if [ -d "$BOX_HOME/.gitconfig" ]; then
  echo "  - Removing invalid .gitconfig directory"
  rmdir "$BOX_HOME/.gitconfig"
fi

# Create proper git config file if it doesn't exist
if [ ! -f "$BOX_HOME/.gitconfig" ]; then
  echo "  - Creating git configuration"
  echo "[user]" > "$BOX_HOME/.gitconfig"
  echo "  name = Hive-Mind Bot" >> "$BOX_HOME/.gitconfig"
  echo "  email = hive@localhost" >> "$BOX_HOME/.gitconfig"
  echo "[init]" >> "$BOX_HOME/.gitconfig"
  echo "  defaultBranch = main" >> "$BOX_HOME/.gitconfig"
  echo "[safe]" >> "$BOX_HOME/.gitconfig"
  echo "  directory = *" >> "$BOX_HOME/.gitconfig"
  chown box:box "$BOX_HOME/.gitconfig"
fi

# Fix Claude and GitHub config directories
echo "  - Setting up Claude and GitHub directories"
mkdir -p "$BOX_HOME/.claude/plugins" "$BOX_HOME/.config/gh" "$BOX_HOME/.codex"
chown -R box:box "$BOX_HOME/.claude" "$BOX_HOME/.config" "$BOX_HOME/.codex"
chown -R box:box /app/claude-logs /app/claude-sessions /app/output
mkdir -p "$BOX_HOME/.hive-mind" && chown box:box "$BOX_HOME/.hive-mind" || exit 1

# Ensure /tmp has proper permissions for git operations
chmod 1777 /tmp

# Pass environment to box user and run main logic
exec su -p -s /bin/bash box -c '
cd /app || exit 1
export HOME=/home/box
export USER=box
export LOGNAME=box

# Set token if provided
if [ -n "$GITHUB_TOKEN" ]; then
  export GH_TOKEN="$GITHUB_TOKEN"
elif [ -n "$GH_TOKEN" ]; then
  export GITHUB_TOKEN="$GH_TOKEN"
fi

# Resolve the storage-aware CLI launchers before the stock Bun binaries.
export PATH="/home/box/.node-bin:/home/box/.local/bin:/home/box/.bun/bin:/home/box/.cargo/bin:$PATH"

# Validate the installed runtime against restored state before either startup
# or the setup terminal. Never auto-repair administrator or persisted state in
# deployment admission, and never hide a failed gate behind a keepalive process.
HIVE_BIN=$(readlink -f "$(command -v hive)") || exit 1
HIVE_SOURCE=$(hive-source) || exit 1
node "$HIVE_SOURCE/verify-agent-runtime.mjs" --record-codex-stock || exit "$?"

# Check if we have auth and URL
auth_status=0
# github-retry-ok: startup probe; on failure the container stays up for manual setup and a restart re-probes
gh auth status >/dev/null 2>&1 || auth_status=$?
if [ "$auth_status" = 0 ] && [ -n "$GITHUB_URL" ]; then
  echo "✓ GitHub authenticated"

  # Build hive-mind command with all environment variables as CLI options
  HIVE_CMD=(node "$HIVE_BIN" "$GITHUB_URL")

  # Add options based on environment variables
  [ -n "$MONITOR_TAG" ] && HIVE_CMD+=(--monitor-tag "$MONITOR_TAG")
  [ "$ALL_ISSUES" = "true" ] && HIVE_CMD+=(--all-issues)
  [ "$SKIP_ISSUES_WITH_PRS" = "true" ] && HIVE_CMD+=(--skip-issues-with-prs)
  [ -n "$CONCURRENCY" ] && HIVE_CMD+=(--concurrency "$CONCURRENCY")
  [ -n "$PULL_REQUESTS_PER_ISSUE" ] && HIVE_CMD+=(--pull-requests-per-issue "$PULL_REQUESTS_PER_ISSUE")
  [ -n "$MODEL" ] && HIVE_CMD+=(--model "$MODEL")
  [ -n "$INTERVAL" ] && HIVE_CMD+=(--interval "$INTERVAL")
  [ -n "$MAX_ISSUES" ] && HIVE_CMD+=(--max-issues "$MAX_ISSUES")
  [ "$DRY_RUN" = "true" ] && HIVE_CMD+=(--dry-run)
  [ "$VERBOSE" = "true" ] && HIVE_CMD+=(--verbose)
  [ "$ONCE" = "true" ] && HIVE_CMD+=(--once)
  [ -n "$MIN_DISK_SPACE" ] && HIVE_CMD+=(--min-disk-space "$MIN_DISK_SPACE")
  [ "$AUTO_CLEANUP" = "true" ] && HIVE_CMD+=(--auto-cleanup)
  [ "$FORK" = "true" ] && HIVE_CMD+=(--fork)
  [ "$ATTACH_LOGS" = "true" ] && HIVE_CMD+=(--attach-logs)
  [ -n "$PROJECT_NUMBER" ] && HIVE_CMD+=(--project-number "$PROJECT_NUMBER")
  [ -n "$PROJECT_OWNER" ] && HIVE_CMD+=(--project-owner "$PROJECT_OWNER")
  [ -n "$PROJECT_STATUS" ] && HIVE_CMD+=(--project-status "$PROJECT_STATUS")
  [ "$PROJECT_MODE" = "true" ] && HIVE_CMD+=(--project-mode)

  # YouTrack integration options
  [ "$YOUTRACK_MODE" = "true" ] && HIVE_CMD+=(--youtrack-mode)
  [ -n "$YOUTRACK_PROJECT_CODE" ] && HIVE_CMD+=(--youtrack-project "$YOUTRACK_PROJECT_CODE")
  [ -n "$YOUTRACK_STAGE" ] && HIVE_CMD+=(--youtrack-stage "$YOUTRACK_STAGE")

  # Target branch for PRs
  [ -n "$TARGET_BRANCH" ] && HIVE_CMD+=(--target-branch "$TARGET_BRANCH")

  # Parse quotes without evaluating expansions. A final empty record proves
  # that parsing finished, including when no extra arguments were supplied.
  if [ -n "$HIVE_ARGS" ]; then
    parsed=false
    while IFS= read -r -d "" word; do
      if [[ -z "$word" ]]; then parsed=true; break; fi
      HIVE_CMD+=("${word:1}")
    done < <(python3 -I -c "import os, shlex, sys
for arg in shlex.split(os.environ[\"HIVE_ARGS\"]):
    sys.stdout.write(\"+\" + arg + chr(0))
sys.stdout.write(chr(0))" 2>/dev/null)
    if [[ "$parsed" != true ]]; then
      echo "Could not parse HIVE_ARGS. Check quotes and Python availability." >&2
      exit 2
    fi
  fi

  echo "✓ Starting hive-mind"
  "${HIVE_CMD[@]}"
  EXIT_CODE=$?

  if [ $EXIT_CODE -ne 0 ]; then
    echo ""
    echo "⚠ Hive-mind failed to start (exit code: $EXIT_CODE)"
    echo ""
    echo "Inspect the preceding hive-mind diagnostics before restarting."
    exit "$EXIT_CODE"
  fi
else
  echo ""
  if [ "$auth_status" != 0 ]; then
    echo "⚠ Could not verify GitHub authentication (exit $auth_status). Check connectivity and run hive-manager auth github as box or set GITHUB_TOKEN"
  fi
  if [ -z "$GITHUB_URL" ]; then
    echo "⚠ GITHUB_URL not set. Set it in Coolify environment variables"
  fi
  echo ""
  echo "Container running. Access terminal to configure."
  echo "Keeping container alive..."
  # Keep container running without consuming CPU
  tail -f /dev/null
fi
'
