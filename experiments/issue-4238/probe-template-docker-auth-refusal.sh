#!/usr/bin/env bash
# Usage: bash probe-template-docker-auth-refusal.sh js|python|rust /path/to/scripts/preflight-credentials.sh
# Run a template preflight with a synthetic Docker Hub 401 and an available package publisher.
set -euo pipefail

language="${1:?Pass js, python or rust}"
preflight="$(realpath "${2:?Pass the template preflight script}")"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT

cat > "$fixture/curl" <<'CURL'
#!/usr/bin/env bash
case "${!#}" in
  'https://fixture.invalid/token?service=registry.docker.io&scope=repository:fixture/tool:pull,push')
    printf '{"details":"incorrect username or password"}\n401' ;;
  'https://fixture.invalid/-/whoami')
    printf '{"username":"fixture"}\n200' ;;
  'https://fixture.invalid/github-oidc?scope=fixture&audience=pypi')
    printf '{"value":"fixture-oidc-token"}\n200' ;;
  'https://fixture.invalid/_/oidc/mint-token')
    printf '{"token":"fixture-package-token"}\n200' ;;
  *) exit 92 ;;
esac
CURL
chmod +x "$fixture/curl"
cd "$fixture"

case "$language" in
  js)
    printf '{"name":"fixture-package","maintainers":["fixture"]}\n' > package.json
    publisher=(NPM_REGISTRY=https://fixture.invalid NPM_TOKEN=fixture-npm-token)
    ;;
  python)
    publisher=(PYPI_API=https://fixture.invalid ACTIONS_ID_TOKEN_REQUEST_URL='https://fixture.invalid/github-oidc?scope=fixture' ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture-request-token)
    ;;
  rust)
    publisher=(CRATES_IO_TRUSTED_PUBLISHING=true CRATES_PREFLIGHT_PHASE=availability ACTIONS_ID_TOKEN_REQUEST_URL=https://fixture.invalid/github-oidc ACTIONS_ID_TOKEN_REQUEST_TOKEN=fixture-request-token)
    ;;
  *) printf 'Expected js, python or rust\n' >&2; exit 2 ;;
esac

status=0
env -i PATH="$fixture:$PATH" HOME="$fixture" PREFLIGHT_MODE=release \
  DOCKER_AUTH=https://fixture.invalid DOCKER_REGISTRY=https://fixture.invalid \
  DOCKERHUB_IMAGE=fixture/tool DOCKERHUB_USERNAME=fixture DOCKERHUB_TOKEN=fixture-denied-token \
  "${publisher[@]}" bash "$preflight" || status=$?
printf 'Template: %s. Preflight exit: %s\n' "$language" "$status"
