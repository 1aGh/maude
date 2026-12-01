#!/usr/bin/env bash
# Run the conformance probe once by hand and KEEP the container, to read what the agent wrote to its HOME
# (vendor logs, session files) when a probe is red. scripts/check-agent-image.sh runs it with --rm.
#
#   infra/agent/probe/debug-run.sh <claude|codex|gemini> <image> <out-dir>
#
# Afterwards: `docker cp agent-probe-debug-<provider>:/tmp <dir>` and `docker rm -f agent-probe-debug-<provider>`.
set -euo pipefail
P="${1:?provider}"; IMG="${2:?image}"; OUT="${3:?out dir}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$P" in claude) H=anthropic.internal ;; codex) H=openai.internal ;; gemini) H=gemini.internal ;; *) exit 2 ;; esac
rm -rf "$OUT"; mkdir -p "$OUT"; chmod 777 "$OUT"
docker rm -f "agent-probe-debug-$P" >/dev/null 2>&1 || true
# PROBE_DOCKER_ARGS: extra `docker run` flags (e.g. -v <file>:/etc/codex/config.toml:ro to try a config without a rebuild).
# shellcheck disable=SC2086
docker run --name "agent-probe-debug-$P" --network none --dns 127.0.0.1 --sysctl net.ipv4.ip_unprivileged_port_start=0 \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined ${PROBE_DOCKER_ARGS:-} \
  --add-host "$H:127.0.0.1" --add-host cell.internal:127.0.0.1 \
  -e "MAUDE_AGENT_PROVIDER=$P" -e MAUDE_AGENT_CELL_URL=http://cell.internal -e MAUDE_AGENT_SESSION=check_session_0001 -e MAUDE_NO_EGRESS=1 \
  -v "$HERE:/probe:ro" -v "$OUT:/out" "$IMG" node /probe/probe.mjs --out /out "${@:4}"
