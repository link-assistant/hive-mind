#!/bin/sh
if [ "$1" = push ]; then
  printf 'WRITE git %s\n' "$*" >> "$SOLVE_FIXTURE_COMMANDS"
  exit 1
fi
if [ "$1" = clone ] && [ "$2" = -- ]; then
  case "$3" in
    https://gitlab.com/fixture/group/repo.git|https://bitbucket.org/fixture/repo.git)
      PATH="$SOLVE_FIXTURE_REAL_PATH" exec git clone "$SOLVE_FIXTURE_REMOTE" "$4" ;;
  esac
fi
PATH="$SOLVE_FIXTURE_REAL_PATH" exec git "$@"
