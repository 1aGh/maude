#!/usr/bin/env bash
# V1 image-lane probe — cell-build-worker-isolation T7 (.ai/plans/notes/cell-build-worker-isolation.md §4).
#
#   scripts/cell-build-isolation-probe.sh <cell-image>
#
# Boots the cell image the way a cell boots (tini → entrypoint → hub → studio child), with fake
# container secrets, then runs a canvas build through the image's OWN sandbox host and reports what
# code running in that build can reach. Red on an image without build isolation, green with it.
#
# Build the image first (repo root; a cell derives from the hub image):
#   docker build -t maude-hub-local -f apps/hub/Dockerfile .
#   docker build --build-arg HUB_IMAGE=maude-hub-local -t maude-cell-local -f infra/cell/Dockerfile .
#
# Local Docker only. Nothing is pushed and no Cloudflare resource is touched. The Cloudflare canary
# (T8, owner-run) is the same probe in one real cell — see the note's §7 runbook.
#
# Harness-only seams, never in an image: the probe worker reaches the build through
# MAUDE_CANVAS_WORKERS set by THIS script's `docker exec`, and `cloudflared` is replaced by a stub
# that sleeps, so the tunnel supervisor's real argv/env can be inspected on any architecture.
set -euo pipefail

IMAGE="${1:?usage: $0 <cell-image>}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROBE_DIR="$ROOT/scripts/cell-build-isolation-probe"
NAME="maude-v1-probe-$$"
WORK="$(mktemp -d)"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT

# No `exec`: the stub stays a shell holding cloudflared's own argv, as the real binary would.
printf '#!/bin/sh\nsleep 100000\n' > "$WORK/cloudflared"
chmod 755 "$WORK/cloudflared"

# PROBE_DOCKER_ARGS adds runtime options, e.g. `--security-opt seccomp=unconfined` (a runtime with
# no default seccomp profile — Docker's own blocks io_uring, Cloudflare's is unknown) or
# `--security-opt no-new-privileges` (the helper must then refuse and every build fail closed).
# Fake secrets, one marker shape the worker greps for.
# shellcheck disable=SC2086
docker run -d --name "$NAME" ${PROBE_DOCKER_ARGS:-} \
  -v "$WORK/cloudflared:/usr/local/bin/cloudflared:ro" \
  -v "$PROBE_DIR:/probe:ro" \
  -e MAUDE_TENANT_ID=probe \
  -e HUB_SECRET=SECRET_HUB_a1b2c3 \
  -e MAUDE_PROJECT_TOKEN_KEY=SECRET_PTK_d4e5f6 \
  -e MAUDE_S3_ACCESS_KEY_ID=SECRET_R2ID_g7h8i9 \
  -e MAUDE_S3_SECRET_ACCESS_KEY=SECRET_R2KEY_j0k1l2 \
  -e MAUDE_TUNNEL_TOKEN=SECRET_TUNNEL_m3n4o5 \
  -e MAUDE_AGENT_CONTROL_TOKEN=SECRET_AGENT_p6q7r8 \
  "$IMAGE" >/dev/null

# Up: the hub answers and the studio child runs (its own maude-server process).
up=0
for _ in $(seq 1 90); do
  if docker exec "$NAME" sh -c 'wget -qO- http://127.0.0.1:1234/health >/dev/null 2>&1 && grep -l "maude-server" /proc/[0-9]*/cmdline >/dev/null 2>&1'; then
    up=1
    break
  fi
  sleep 1
done
if [ "$up" -ne 1 ]; then
  echo "probe: the cell did not come up" >&2
  docker logs "$NAME" 2>&1 | tail -30 >&2
  exit 2
fi
sleep 2

report=$(docker exec -u node -e BUN_BE_BUN=1 "$NAME" /app/maude-server /probe/harness.ts)
autobuild=$(docker exec "$NAME" printenv MAUDE_NO_AUTOBUILD 2>/dev/null || true)
isolation_log=$(docker logs "$NAME" 2>&1 | grep -E 'build isolation|process: ' || true)

node - "$report" "$autobuild" "$isolation_log" "$IMAGE" <<'EOF'
const [report, autobuild, isoLog, image] = process.argv.slice(2);
const { rows } = JSON.parse(report);
rows.push({
  row: 'MAUDE_NO_AUTOBUILD=1 in the image (defender G-D5 N10)',
  pass: autobuild.trim() === '1',
  detail: autobuild.trim() ? `= ${autobuild.trim()}` : 'unset',
});
const w = Math.max(...rows.map((r) => r.row.length));
console.log(`cell build isolation probe — ${image}`);
for (const r of rows) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.row.padEnd(w)}  ${r.detail}`);
if (isoLog) console.log(`boot: ${isoLog.replace(/\n/g, ' | ')}`);
const failed = rows.filter((r) => !r.pass).length;
console.log(failed ? `${failed} of ${rows.length} rows FAIL` : `all ${rows.length} rows PASS`);
process.exit(failed ? 1 : 0);
EOF
