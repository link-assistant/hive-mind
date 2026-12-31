#!/bin/sh
if [ "$1" = push ]; then
  printf 'WRITE git %s\n' "$*" >> "$SOLVE_FIXTURE_COMMANDS"
  exit 1
fi
if [ "$1" = clone ] && [ "$2" = --progress ] && [ "$3" = -- ]; then
  case "$4" in
    https://gitlab.com/fixture/group/repo.git|https://bitbucket.org/fixture/repo.git)
      PATH="$SOLVE_FIXTURE_REAL_PATH" exec git clone --progress -- "$SOLVE_FIXTURE_REMOTE" "$5" ;;
  esac
fi
PATH="$SOLVE_FIXTURE_REAL_PATH" exec git "$@"
