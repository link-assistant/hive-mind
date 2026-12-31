#!/bin/sh
# Entrypoint of the hive-mind-dind image. It runs at every container start,
# including `docker start` of a stopped task container and containers created
# from `docker commit` (in-place resume). It removes the nested dockerd's stale
# pid files, then hands off to box-dind's entrypoint, which starts dockerd and
# runs the command (issue #3214).

cleanup=/usr/local/sbin/hive-mind-dind-clear-stale-pids

warn_cleanup() {
  echo "[hive-mind-dind] WARN: PID cleanup unconfirmed. Verify the nested daemon before launching tasks." >&2
}

if [ "${DIND_SKIP_DAEMON:-0}" != "1" ]; then
  if [ ! -x "$cleanup" ]; then
    warn_cleanup
  elif [ "$(id -u)" -eq 0 ]; then
    "$cleanup" || warn_cleanup
  elif command -v sudo >/dev/null 2>&1; then
    sudo -n "$cleanup" || warn_cleanup
  else
    warn_cleanup
  fi
fi

exec /usr/local/bin/dind-entrypoint.sh "$@"
