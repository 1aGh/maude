#!/usr/bin/env bash
# The agent sidecar image's containment gate — DDR-253, Task 2.1.
#
# Builds the image (or takes a built one) and proves, by RUNNING it, the properties
# the plan relies on. It is the pair gate to scripts/check-cloud-binary.sh: that
# one proves the CELL has no agent in it; this one proves the AGENT has no cell in
# it. It touches neither that script nor infra/cell/*.
#
#   scripts/check-agent-image.sh                          # build + check the claude image
#   scripts/check-agent-image.sh --provider codex
#   scripts/check-agent-image.sh --image <ref>            # check an image already built (no build)
#   scripts/check-agent-image.sh --stub-server            # verify everything BUT the real agent binary
#   scripts/check-agent-image.sh --rm-image               # remove the image it built when done
#
# `--stub-server` swaps the compiled agent entry (apps/studio/agent-main.ts, built by
# apps/studio/scripts/build-agent.sh) for a stand-in, so the rest of the image can be
# checked quickly or on a base where the entry is missing. The stub image is labelled
# and the release workflow refuses it. The real build is held by the same containment
# assertion: a binary that carried the cell's secret vocabulary would be REFUSED.
#
# Needs docker. Nothing here pulls from or pushes to a registry beyond the base
# images, and nothing needs a secret: every key is the placeholder or a dummy.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

PROVIDER=claude
IMAGE=""
STUB=0
RM_IMAGE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --provider) PROVIDER="${2:-}"; shift 2 ;;
    --image) IMAGE="${2:-}"; shift 2 ;;
    --stub-server) STUB=1; shift ;;
    --rm-image) RM_IMAGE=1; shift ;;
    -h | --help) sed -n 2,22p "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$PROVIDER" in claude | codex | gemini) ;; *) echo "provider must be claude|codex|gemini" >&2; exit 2 ;; esac

# Ceilings, amd64, `docker image inspect --format '{{.Size}}'` (the number the other
# size gate reads, scripts/check-image-size.sh). Measured at Task 2.1 as the stub-server
# image + the 102 MB plain compiled server (claude 900+102, codex 1117+102, gemini 603+102),
# ~12% headroom: a ceiling with 100 MB of slack never fires. The plan's F4 guessed 800 MB for
# Claude; node (116 MB), git with its perl (~110 MB) and the vendor's 250 MB native binary put
# the honest number near 1 GB. Re-measure with the real agent binary.
case "$PROVIDER" in
  claude) CEILING_MB=1120 ;;
  codex) CEILING_MB=1370 ;;
  gemini) CEILING_MB=790 ;;
esac

fail=0
ok() { echo "[agent-image] ok: $*"; }
bad() { echo "[agent-image] FAIL: $*" >&2; fail=1; }

# ---- 0. the gate can go red (the rule check-cloud-binary.sh was built on) ----
# An assertion nobody has seen fail is not an assertion. Plant the cell's secret
# name in an otherwise clean tree and require the script to refuse it.
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/opt/agent/node_modules/@agentclientprotocol/claude-agent-acp/dist" \
  "$T/opt/agent/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64" "$T/opt/maude/bin" "$T/opt/maude/plugins" "$T/usr/bin"
echo claude > "$T/opt/agent/provider"
: > "$T/opt/agent/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"
: > "$T/opt/agent/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude"
chmod 755 "$T/opt/agent/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude"
echo 'clean' > "$T/opt/maude/bin/maude-agent"
for t in bwrap socat tini git node; do : > "$T/usr/bin/$t"; chmod 755 "$T/usr/bin/$t"; done
if ! AGENT_ROOT="$T" AGENT_PROVIDER=claude sh infra/agent/assert-agent-containment.sh >/dev/null 2>&1; then
  bad "the containment assertion refuses a CLEAN fixture — it cannot tell clean from dirty"
else
  echo 'x MAUDE_S3_SECRET_ACCESS_KEY x' > "$T/opt/maude/bin/maude-agent"
  if AGENT_ROOT="$T" AGENT_PROVIDER=claude sh infra/agent/assert-agent-containment.sh >/dev/null 2>&1; then
    bad "the containment assertion passed a fixture that carries the cell's secret name — the gate cannot go red"
  else
    ok "the containment assertion goes red on a planted secret name, and green on a clean tree"
  fi
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "[agent-image] docker is not on PATH — only the fixture half ran" >&2
  [ "$fail" = 0 ] || exit 1
  exit 0
fi

# ---- 1. build ------------------------------------------------------------------
BUILT=0
if [ -z "$IMAGE" ]; then
  IMAGE="maude-agent-${PROVIDER}:check"
  ARGS=(--build-arg "PROVIDER=${PROVIDER}")
  [ "$STUB" = 1 ] && ARGS+=(--build-arg SERVER_SOURCE=stub)
  echo "[agent-image] building $IMAGE ..."
  if ! docker build -f infra/agent/Dockerfile "${ARGS[@]}" -t "$IMAGE" .; then
    echo "[agent-image] FAIL: the image did not build. If the log above ends in the containment assertion naming the" >&2
    echo "              cell's secret vocabulary, the agent binary is not clean; use --stub-server" >&2
    echo "              to check the rest of the image meanwhile." >&2
    exit 1
  fi
  BUILT=1
fi
cleanup() { rm -rf "$T"; [ "$RM_IMAGE" = 1 ] && [ "$BUILT" = 1 ] && docker image rm -f "$IMAGE" >/dev/null 2>&1 || true; }
trap cleanup EXIT

SOURCE="$(docker image inspect "$IMAGE" --format '{{ index .Config.Labels "maude.agent.server-source" }}')"
echo "[agent-image] image $IMAGE (server source: ${SOURCE:-unlabelled})"

# Everything below runs with NO network: the sidecar must not need one to boot or to
# speak ACP (it talks to the gate over an internal host the platform adds).
RUN=(docker run --rm --network none)
GOOD_ENV=(-e "MAUDE_AGENT_PROVIDER=${PROVIDER}" -e MAUDE_AGENT_CELL_URL=http://cell.internal
  -e MAUDE_AGENT_SESSION=check_session_0001 -e MAUDE_NO_EGRESS=1 )

# ---- 2. the image's own containment assertion, against the built image ---------
if "${RUN[@]}" --user 0 --entrypoint /opt/agent/assert-agent-containment.sh "$IMAGE"; then
  ok "assert-agent-containment.sh is green inside the built image (as root, so ownership is checked)"
else
  bad "assert-agent-containment.sh is red inside the built image"
fi

# ---- 3. who runs ----------------------------------------------------------------
UID_IN="$("${RUN[@]}" --entrypoint id "$IMAGE" -u)"
if [ "$UID_IN" = "10001" ]; then ok "the agent runs as uid 10001, not root"; else bad "the image runs as uid $UID_IN"; fi

# ---- 4. the env allow-list, in the image ----------------------------------------
ENVOUT="$("${RUN[@]}" "${GOOD_ENV[@]}" "$IMAGE" env 2>&1)" || { bad "the allow-list did not boot: $ENVOUT"; ENVOUT=""; }
if [ -n "$ENVOUT" ]; then
  case "$PROVIDER" in claude) KV=ANTHROPIC_API_KEY ;; codex) KV=OPENAI_API_KEY ;; gemini) KV=GEMINI_API_KEY ;; esac
  if echo "$ENVOUT" | grep -qx "${KV}=maude-gate-placeholder" \
    && ! echo "$ENVOUT" | grep -Eiq '(SECRET|TOKEN|PASSWORD|MAUDE_S3_|^HUB_|^CLOUDFLARE_|^AWS_)'; then
    ok "booted on the allow-list: the agent's env holds the placeholder key and no secret-shaped name"
  else
    bad "the agent's env is not what the allow-list promises: $(echo "$ENVOUT" | cut -d= -f1 | tr '\n' ' ')"
  fi
fi
PLATFORM=(-e CLOUDFLARE_LOCATION=x -e CLOUDFLARE_NODE_ID=x -e CLOUDFLARE_REGION=x -e CLOUDFLARE_DEPLOYMENT_ID=x
  -e CLOUDFLARE_COUNTRY_A2=x -e CLOUDFLARE_DURABLE_OBJECT_ID=x -e CLOUDFLARE_APPLICATION_ID=x -e CLOUDFLARE_PLACEMENT_ID=x)
if OUT="$("${RUN[@]}" "${GOOD_ENV[@]}" "${PLATFORM[@]}" "$IMAGE" env 2>&1)" && ! echo "$OUT" | grep -q '^CLOUDFLARE_'; then
  ok "the 8 Cloudflare platform names boot and are not passed on"
else
  bad "the 8 Cloudflare platform names did not boot cleanly or reached the agent"
fi

refuses() { # refuses <label> <-e flags...>
  local label="$1"; shift
  local out code=0
  out="$("${RUN[@]}" "${GOOD_ENV[@]}" "$@" "$IMAGE" env 2>&1)" || code=$?
  if [ "$code" = 78 ] && ! echo "$out" | grep -q 'canary-7f3a'; then ok "refuses to boot on $label (exit 78, value not printed)"
  else bad "did not refuse $label (exit $code)"; fi
}
refuses HUB_SECRET -e HUB_SECRET=canary-7f3a
refuses MAUDE_S3_SECRET_ACCESS_KEY -e MAUDE_S3_SECRET_ACCESS_KEY=canary-7f3a
refuses MAUDE_AGENT_TOKEN -e MAUDE_AGENT_TOKEN=canary-7f3a
refuses CLOUDFLARE_API_TOKEN -e CLOUDFLARE_API_TOKEN=canary-7f3a
refuses "a real-looking provider key" -e "ANTHROPIC_API_KEY=sk-ant-api03-canary-7f3a-$(printf 'A%.0s' $(seq 1 90))"
refuses "an unlisted variable" -e FOO=canary-7f3a

# ---- 5. read-only to the agent (A-S1) ---------------------------------------------
RO_PATHS=(/opt/agent/entrypoint.sh /opt/agent/provider /opt/maude/bin/maude-agent /opt/maude/plugins/design/README.md)
for d in /etc/claude-code/managed-settings.json /etc/codex/config.toml /etc/gemini-cli/settings.json; do
  "${RUN[@]}" --entrypoint test "$IMAGE" -f "$d" && RO_PATHS+=("$d")
done
RW_OK=1
for p in "${RO_PATHS[@]}"; do
  if "${RUN[@]}" --entrypoint sh "$IMAGE" -c "echo x >> '$p'" 2>/dev/null; then bad "the agent's uid can write $p"; RW_OK=0; fi
done
if "${RUN[@]}" --entrypoint sh "$IMAGE" -c 'touch /opt/agent/new /opt/maude/plugins/new' 2>/dev/null; then
  bad "the agent's uid can create files under /opt"; RW_OK=0
fi
[ "$RW_OK" = 1 ] && ok "runtime config, hooks and plugin text are read-only to the agent: ${RO_PATHS[*]}"
"${RUN[@]}" --entrypoint sh "$IMAGE" -c 'touch /work/probe' 2>/dev/null && ok "/work (the scratch checkout) is writable" || bad "/work is not writable"

# ---- 6. the adapter speaks ACP (no network, no key) ---------------------------------
case "$PROVIDER" in claude) ADAPTER=(claude-agent-acp) ;; codex) ADAPTER=(codex-acp) ;; gemini) ADAPTER=(gemini --acp) ;; esac
{
  INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}}}'
  # stdin stays OPEN until the reply arrives: an adapter that fronts a second process (codex-acp)
  # exits on EOF before that process has answered.
  OUTF="$T/acp-reply"
  CNAME="agent-check-$$"
  : > "$OUTF"
  ( printf '%s\n' "$INIT"; sleep 100 ) 2>/dev/null | "${RUN[@]}" -i --name "$CNAME" "${GOOD_ENV[@]}" "$IMAGE" "${ADAPTER[@]}" > "$OUTF" 2>/dev/null &
  PIPE_PID=$!
  for _ in $(seq 1 90); do
    grep -q 'agentCapabilities' "$OUTF" 2>/dev/null && break
    sleep 1
  done
  docker kill "$CNAME" >/dev/null 2>&1 || true
  kill "$PIPE_PID" 2>/dev/null || true
  wait "$PIPE_PID" 2>/dev/null || true
  REPLY="$(head -c 4000 "$OUTF")"
  if echo "$REPLY" | grep -q '"id":1' && echo "$REPLY" | grep -q 'agentCapabilities'; then
    ok "${ADAPTER[0]} answers ACP initialize with no network and no key"
  else
    bad "${ADAPTER[0]} did not answer ACP initialize within 90 s: ${REPLY:0:300}"
  fi
}

# ---- 7. size --------------------------------------------------------------------------
BYTES="$(docker image inspect "$IMAGE" --format '{{.Size}}')"
MB=$((BYTES / 1000000))
if [ "$MB" -gt "$CEILING_MB" ]; then
  bad "$IMAGE is ${MB} MB, over the ${CEILING_MB} MB ceiling for the $PROVIDER image. Image size is a suspect in the 2026-08-03 cell cold-start outage (scripts/check-image-size.sh); check for a second copy of something before raising it."
else
  ok "${MB} MB (ceiling ${CEILING_MB} MB)"
fi

[ "$fail" = 0 ] || { echo "[agent-image] FAILED" >&2; exit 1; }
echo "[agent-image] PASS ($PROVIDER, ${MB} MB, server source: ${SOURCE:-unlabelled})"
