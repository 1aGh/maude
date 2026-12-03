#!/bin/sh
# BUILD-TIME containment assertion — DDR-193 §2.
#
# Three places hold this line, deliberately:
#   1. `scripts/check-containment.sh` in CI, at review time, where it is cheap;
#   2. HERE, at image build time, so a bad base image never becomes an artifact;
#   3. `entrypoint.sh` at boot, so a hand-modified image also fails loud.
#
# WHY THIS IS ITS OWN FILE. The cell Dockerfile must not contain the strings
# `playwright` / `puppeteer` / `chromium` at all: the CI gate refuses any
# Dockerfile whose RUN/COPY/ADD lines name a browser, and it cannot tell an
# INSTALL from an ASSERTION. Keeping the assertion here means the gate stays
# maximally strict — it never has to be taught an exception — while the check
# still runs. A guard you had to loosen to keep your build green is a guard
# that will be loosened again.
set -eu

fail=0

for mod in playwright playwright-core puppeteer puppeteer-core; do
  if [ -d "/app/node_modules/$mod" ]; then
    echo "containment: /app/node_modules/$mod is present (DDR-193 §2)." >&2
    fail=1
  fi
done

for bin in chromium chromium-browser google-chrome firefox; do
  if command -v "$bin" >/dev/null 2>&1; then
    echo "containment: a browser ($bin) is on PATH (DDR-193 §2)." >&2
    fail=1
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "A cell must never be able to render tenant-authored TSX." >&2
  echo "Refusing to build — a cell that CAN render is one import() from doing it." >&2
  exit 1
fi

# ---- the canvas build runs as its own uid (V1 gate, DDR-193 §2 as amended 2026-12-03) ----------
#
# A build parses source a co-member wrote. It runs as `canvasbuild` through ONE file-capped helper
# (cell-build-worker-isolation T2/T4), so the image's whole privilege surface is that helper's two
# capabilities: no setuid file, no other capability, the hub's data unreadable to the build.
HELPER=/usr/local/libexec/maude/run-as-builder
iso() { echo "containment (build isolation): $*" >&2; fail=1; }

if ! command -v getcap >/dev/null 2>&1; then
  iso "getcap is not available to verify file capabilities (install libcap2-bin for this step)."
else
  caps=$(getcap -r / 2>/dev/null | grep -v '^/proc/' || true)
  if [ "$(printf '%s\n' "$caps" | grep -c .)" -ne 1 ]; then
    iso "expected exactly one file with capabilities, found: ${caps:-none}"
  fi
  case "$caps" in
    "$HELPER cap_setgid,cap_setuid=ep" | "$HELPER = cap_setgid,cap_setuid+ep") ;;
    *) iso "$HELPER must carry exactly cap_setgid,cap_setuid=ep (found: ${caps:-none})" ;;
  esac
fi

setid=$(find / -xdev -type f -perm /6000 2>/dev/null || true)
[ -z "$setid" ] || iso "setuid/setgid files present: $(echo "$setid" | tr '\n' ' ')"

if [ ! -f "$HELPER" ]; then
  iso "$HELPER is missing — a cell cannot build canvases without it, and must not build as node."
else
  [ "$(stat -c '%U:%G %a' "$HELPER")" = "root:node 750" ] \
    || iso "$HELPER must be root:node 0750 (is $(stat -c '%U:%G %a' "$HELPER"))"
  pfc=$("$HELPER" --print-filter 2>/dev/null) || iso "$HELPER --print-filter failed"
  # Default-deny, foreign ABIs killed, and no socket or io_uring call allowed under any condition.
  echo "$pfc" | grep -q 'action ALLOW;' || iso "the seccomp filter allows nothing — not the helper's filter"
  echo "$pfc" | grep -A1 '^# default action' | grep -q 'action ALLOW' \
    && iso "the seccomp filter's default action is ALLOW — it must be an allowlist"
  echo "$pfc" | grep -A1 '^# invalid architecture action' | grep -q 'action KILL' \
    || iso "the seccomp filter does not kill a foreign-ABI syscall (i386/x32/aarch32)"
  for sc in socket socketpair connect io_uring_setup io_uring_enter io_uring_register ptrace process_vm_readv; do
    if echo "$pfc" | grep -A2 "syscall \"$sc\"" | grep -q 'action ALLOW'; then
      iso "the seccomp filter allows $sc"
    fi
  done
fi

if ! getent passwd canvasbuild >/dev/null 2>&1; then
  iso "the canvasbuild user is missing"
else
  [ "$(id -u canvasbuild):$(id -g canvasbuild)" = "10002:10002" ] \
    || iso "canvasbuild must be uid/gid 10002 (compiled into the helper)"
  id -nG canvasbuild | tr ' ' '\n' | grep -qx node && iso "canvasbuild must not be in group node"
fi

[ "$(stat -c '%U %a' /data 2>/dev/null)" = "node 700" ] || iso "/data must be node-owned 0700"

if [ "$fail" -ne 0 ]; then
  echo "Refusing to build — a canvas build must not reach the hub's secrets, data or network." >&2
  exit 1
fi

echo "[cell] containment asserted at build time — no renderer in this image; canvas builds run as canvasbuild"
