#!/bin/sh
# local-build-as.sh — `MAUDE_BUILD_AS` for the LOCAL cell (scripts/dev/local-cell.mjs), and for nothing else.
#
# A real cell runs every canvas build through `infra/cell/run-as-builder.c` (its own uid, no capabilities, a seccomp
# allowlist) and refuses to build without it — so on a laptop, where that program does not exist, no canvas could be
# drawn ("can't be drawn right now") and the local cell could only prove file sync. This runs the same worker as you.
case "$1" in
  --kill)
    kill -9 "$2" 2>/dev/null
    exit 0
    ;;
  --reap) exit 0 ;; # there is no builder uid here whose processes could be told apart from yours
esac
exec "$@"
