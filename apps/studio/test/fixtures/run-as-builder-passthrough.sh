#!/bin/sh
# Test stand-in for infra/cell/run-as-builder (V1 T3). A workspace-mode test server builds canvases
# through a helper or not at all (canvas-build-sandbox.ts fails closed); off Linux and without file
# capabilities the real helper cannot switch uid, so tests wrap the worker in this pass-through.
# The uid switch, seccomp filter and reap are proven by scripts/cell-build-isolation-probe.sh.
case "$1" in
  --reap) exit 0 ;;
  --kill) kill -9 "$2" 2>/dev/null; exit 0 ;;
  *) exec "$@" ;;
esac
