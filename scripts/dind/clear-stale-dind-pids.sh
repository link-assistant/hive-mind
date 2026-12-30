#!/bin/sh
# Remove dockerd/containerd pid files left behind by an earlier run of this
# container, so the nested dockerd can start (issue #3214).
#
# `docker start` of a stopped task container and a container created from
# `docker commit` both keep /var/run from the previous run. The new run has a
# fresh PID namespace, so the recorded PID usually names an unrelated process,
# and dockerd then refuses to start: "delete /var/run/docker.pid: process with
# PID 25 is still running". A stale containerd.pid makes dockerd wait for a
# containerd that is not there.
#
# A pid file is kept only when its PID is a running process with the expected
# name (/proc/<pid>/comm). The image runs this as root before box-dind's
# entrypoint starts dockerd; see scripts/dind/hive-mind-dind-entrypoint.sh.
#
# Workaround for older bases and standalone containerd. Box PR 134
# handles dockerd and its managed containerd in the current image.
# https://github.com/link-foundation/box/issues/133
#
# HIVE_MIND_DIND_STATE_ROOT prefixes /var/run and /proc for tests.

state_root="${HIVE_MIND_DIND_STATE_ROOT:-}"

clear_stale_pid_file() {
  pid_file="$1"
  expected="$2"
  path="${state_root}${pid_file}"
  if [ -L "$path" ]; then
    echo "[hive-mind-dind] WARN: refusing linked ${pid_file}" >&2
    return 0
  fi
  [ -f "$path" ] || return 0

  before=$(stat -c '%d:%i:%s:%y:%z' "$path") || return 1
  if ! pid=$(head -c 32 "$path"); then
    echo "[hive-mind-dind] WARN: cannot read ${pid_file}" >&2
    return 1
  fi
  case "$pid" in
    '' | *[!0-9]*) pid= ;;
    *)
      if [ -d "${state_root}/proc/${pid}" ]; then
        if ! comm=$(cat "${state_root}/proc/${pid}/comm" 2>/dev/null) || [ -z "$comm" ]; then
          echo "[hive-mind-dind] WARN: cannot verify owner of ${pid_file}" >&2
          return 1
        fi
        [ "$comm" = "$expected" ] && return 0
      fi
      ;;
  esac

  if [ "$before" != "$(stat -c '%d:%i:%s:%y:%z' "$path")" ]; then
    echo "[hive-mind-dind] WARN: ${pid_file} changed during cleanup" >&2
    return 1
  fi
  if rm -f "$path"; then
    echo "[hive-mind-dind] removed stale ${pid_file} (pid ${pid:-none} is not a running ${expected})"
  else
    echo "[hive-mind-dind] WARN: cannot remove stale ${pid_file}" >&2
  fi
}

# Custom bases can predate the upstream fix. Check the entrypoint actually
# installed, including the call site, rather than inferring it from a tag.
entry="${state_root}/usr/local/bin/dind-entrypoint.sh"
if ! { [ -f "$entry" ] &&
  grep -Eq '^[[:space:]]*clear_stale_pid_files$' "$entry" &&
  grep -Fq 'remove_stale_pid_file "$DIND_DOCKERD_PID_FILE" dockerd' "$entry" &&
  grep -Fq 'remove_stale_pid_file "$DIND_CONTAINERD_PID_FILE" containerd' "$entry"; }; then
  clear_stale_pid_file /var/run/docker.pid dockerd
  clear_stale_pid_file /var/run/docker/containerd/containerd.pid containerd
fi
clear_stale_pid_file /var/run/containerd/containerd.pid containerd
exit 0
