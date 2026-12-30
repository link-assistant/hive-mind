#!/usr/bin/env bash
# Install a pinned lychee release with retries and a SHA-256 check.
#
# Issue #4025: lycheeverse/lychee-action@v2 downloads lychee with a single
# `curl -sfLO` and no retry. One transient error from GitHub's release CDN
# (run 42570340566, curl exit 22 after 11 s) failed the Broken Link Checker
# on main although no link was broken. This installer retries every
# transient failure and refuses a binary whose checksum does not match the
# one published next to the release asset.
#
# Usage: LYCHEE_VERSION=v0.24.2 scripts/install-lychee.sh [install-dir]
# Debug:  LYCHEE_INSTALL_DEBUG=1 prints every command.
set -euo pipefail
[ "${LYCHEE_INSTALL_DEBUG:-}" = 1 ] && set -x

version="${LYCHEE_VERSION:?LYCHEE_VERSION is required, e.g. v0.24.2}"
if ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error title=lychee install::LYCHEE_VERSION must be a pinned release such as v0.24.2." >&2
  exit 1
fi
install_dir="${1:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/lychee/bin}"
case "$(uname -m)" in
  x86_64 | amd64) arch=x86_64 ;;
  aarch64 | arm64) arch=aarch64 ;;
  *)
    echo "::error title=lychee install::Unsupported architecture $(uname -m)." >&2
    exit 1
    ;;
esac
asset="lychee-${arch}-unknown-linux-gnu.tar.gz"
base_url="${LYCHEE_DOWNLOAD_BASE_URL:-https://github.com/lycheeverse/lychee/releases/download}/lychee-${version}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# --retry-all-errors also retries HTTP 5xx/429 and dropped connections; --fail
# keeps an error page from being saved as the archive.
fetch() {
  curl --fail --silent --show-error --location \
    --retry "${LYCHEE_DOWNLOAD_RETRIES:-5}" --retry-all-errors --retry-delay "${LYCHEE_DOWNLOAD_RETRY_DELAY:-5}" \
    --connect-timeout 20 --max-time 120 \
    --output "$2" "$1"
}

echo "Downloading lychee ${version} (${asset})"
if ! fetch "${base_url}/${asset}" "$work/$asset" || ! fetch "${base_url}/${asset}.sha256" "$work/$asset.sha256"; then
  echo "::error title=lychee install::Could not download lychee ${version} (${asset}) after retries. GitHub's release download service may be unavailable; re-run the job." >&2
  exit 1
fi

expected="$(awk 'NF { if (++lines > 1) exit 1; print $1 }' "$work/$asset.sha256")"
actual="$(sha256sum "$work/$asset" | awk '{print $1}')"
if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
  echo "::error title=lychee install::Checksum mismatch for ${asset}: check the release assets." >&2
  exit 1
fi

tar -xzf "$work/$asset" -C "$work"
find "$work" -type f -name lychee -perm -u+x -print0 > "$work/binaries"
mapfile -d '' -t binaries < "$work/binaries"
if [ "${#binaries[@]}" -ne 1 ]; then
  echo "::error title=lychee install::Expected exactly one lychee binary in ${asset}." >&2
  exit 1
fi
if ! reported="$("${binaries[0]}" --version)" || [[ "$reported" == *$'\n'* ]] ||
  [[ "$reported" != "lychee ${version#v}" && "$reported" != "lychee ${version#v} ("*")" ]]; then
  echo "::error title=lychee install::Could not verify the lychee ${version} executable." >&2
  exit 1
fi
install -D -m 0755 "${binaries[0]}" "$install_dir/lychee"
cmp "${binaries[0]}" "$install_dir/lychee"
[ -n "${GITHUB_PATH:-}" ] && echo "$install_dir" >> "$GITHUB_PATH"
echo "$reported"
