#!/usr/bin/env bash
set -euo pipefail

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
check=${1:-"$root/scripts/check-bot-state-with-link-cli.sh"}
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

PROBE_CARGO=$(command -v cargo)
export PROBE_CARGO
export PROBE_CRATE="$scratch/crate"
export RUNNER_TEMP="$scratch/runner"
export CARGO_TARGET_DIR="$scratch/target"
mkdir -p "$PROBE_CRATE/src" "$RUNNER_TEMP" "$scratch/bin"
cat > "$PROBE_CRATE/Cargo.toml" <<'TOML'
[package]
name = "clink"
version = "0.1.0"
edition = "2021"
TOML
printf '%s\n' 'fn main() { println!("clink fixture"); }' > "$PROBE_CRATE/src/main.rs"
"$PROBE_CARGO" generate-lockfile --manifest-path "$PROBE_CRATE/Cargo.toml" --offline

# Exercise Cargo's actual install behavior without fetching or compiling Link CLI.
cat > "$scratch/bin/cargo" <<'BASH'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == install && "$2" == link-cli && "$3" == --version && "$4" == =* && "$5" == --locked && "$6" == --root ]]
exec "$PROBE_CARGO" install --path "$PROBE_CRATE" --locked --root "$7" --offline --jobs 1
BASH
cat > "$scratch/bin/node" <<'BASH'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == --test && "$HIVE_MIND_REQUIRE_CLINK" == 1 && "$HIVE_MIND_CLINK" == "$RUNNER_TEMP/link-cli/bin/clink" ]]
[[ $("$HIVE_MIND_CLINK") == 'clink fixture' ]]
echo 'Bot-state tests received the installed absolute clink path.'
BASH
chmod +x "$scratch/bin/cargo" "$scratch/bin/node"

cd "$root"
PATH="$scratch/bin:$PATH" bash "$check" 2>&1 | tee "$scratch/check.log"
if rg -q 'warning: be sure to add .* to your PATH' "$scratch/check.log"; then
  echo 'Cargo reported an unnecessary install-path warning.' >&2
  exit 1
fi
