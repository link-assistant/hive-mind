# shellcheck shell=bash
# Bundled in hive-manager/cli.sh for curl and SSH. Keep arguments as arrays.
github_manager_command() {
  case "$1" in
    login) github_command=(env GH_BROWSER=true gh-setup-git-identity --web --skip-ssh-key) ;;
    # github-retry-ok: interactive status reports the provider response and exit status directly
    status) github_command=(gh auth status --hostname github.com) ;;
    # github-retry-ok: a smoke probe measures one live API request
    smoke) github_command=(gh api rate_limit) ;;
    *) return 1 ;;
  esac
  # Return the command to the caller through its local array.
  (( ${#github_command[@]} ))
}
