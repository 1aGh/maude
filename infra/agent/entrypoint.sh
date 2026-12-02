#!/bin/sh
# Maude agent sidecar entrypoint — DDR-253, Task 2.1.
#
# The agent's whole environment is readable from its own tool shell
# (/proc/1/environ — measured in B0), so the environment is the one place a
# secret must never be. This script is the gate on that:
#
#   1. Every variable the starter passed must be on an EXACT allow-list. Anything
#      else — a token, a key, a cell secret, a stray proxy setting — refuses the
#      boot (exit 78) before the agent exists. Names only are ever printed, never
#      values.
#   2. The provider key variable may hold ONE value: the placeholder. The real
#      key and the agent token are added by the egress gate on the way out, so a
#      key-shaped value here means the platform is mis-configured, and booting
#      would hand it to the agent's shell.
#   3. The agent is exec'd under `env -i` with the allow-listed values plus fixed
#      image constants. Nothing else survives, whatever the base image or the
#      container runtime adds later.
#
# Nothing here reads a path from the environment: the provider comes from the
# file baked beside this script, so a starter cannot point the entrypoint at
# another image's config. Tested by scripts/test/agent-entrypoint.test.mjs.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
die() { echo "[agent] FATAL: $*" >&2; exit 78; }

# ---------------------------------------------------------------- the image
BAKED=$(cat "$HERE/provider" 2>/dev/null || true)
case "$BAKED" in
  claude) KEYVAR=ANTHROPIC_API_KEY ;;
  codex) KEYVAR=OPENAI_API_KEY ;;
  gemini) KEYVAR=GEMINI_API_KEY ;;
  *) die "no valid provider is baked into this image ($HERE/provider)" ;;
esac

# The ONE value the key variable may hold. Never a real key (see 2. above).
PLACEHOLDER=maude-gate-placeholder

# ------------------------------------------------------------ the allow-list
# What the starter (the agent Worker's DO) may pass. Exact names, no patterns.
STARTER="MAUDE_AGENT_PROVIDER MAUDE_AGENT_CELL_URL MAUDE_AGENT_SESSION MAUDE_AGENT_PORT MAUDE_NO_EGRESS CLAUDE_CODE_SUBPROCESS_ENV_SCRUB $KEYVAR"
# The 8 non-secret identifiers Cloudflare Containers injects into every container
# (measured in B0). Tolerated by exact name and NEVER passed on (`env -i` below
# drops them); any other CLOUDFLARE_* is refused.
PLATFORM="CLOUDFLARE_LOCATION CLOUDFLARE_NODE_ID CLOUDFLARE_REGION CLOUDFLARE_DEPLOYMENT_ID CLOUDFLARE_COUNTRY_A2 CLOUDFLARE_DURABLE_OBJECT_ID CLOUDFLARE_APPLICATION_ID CLOUDFLARE_PLACEMENT_ID"
# What a shell, Docker or the node base image set on their own. None carry a value
# the agent does not already have.
BASICS="PATH HOME HOSTNAME LANG PWD OLDPWD SHLVL _ TERM NODE_VERSION YARN_VERSION"

secret_shaped=""
unexpected=""
for name in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do
  case " $STARTER $PLATFORM $BASICS " in *" $name "*) continue ;; esac
  up=$(printf '%s' "$name" | tr 'a-z' 'A-Z')
  case "$up" in
    *SECRET* | *TOKEN* | *KEY* | *PASSWORD* | *PASSWD* | *CREDENTIAL* | MAUDE_S3_* | HUB_* | CELL_* | CLOUDFLARE_* | AWS_* | R2_*)
      secret_shaped="$secret_shaped $name" ;;
    *)
      unexpected="$unexpected $name" ;;
  esac
done
if [ -n "$secret_shaped" ]; then
  die "refusing to boot, a secret-shaped variable is set:$secret_shaped
  The sidecar's env carries no secret: the egress gate adds the key and the token on the way out."
fi
if [ -n "$unexpected" ]; then
  die "refusing to boot, variables outside the allow-list:$unexpected"
fi

# ------------------------------------------------------------- the values
# One line, matches the pattern. A newline in a value would let `grep` pass the
# first line and ignore the rest.
valid() {
  eval "_v=\${$1:-}"
  [ -n "$_v" ] || return 1
  [ "$(printf '%s' "$_v" | wc -l | tr -d ' ')" = 0 ] || return 1
  printf '%s' "$_v" | grep -Eq "$2"
}

[ "${MAUDE_AGENT_PROVIDER:-}" = "$BAKED" ] \
  || die "MAUDE_AGENT_PROVIDER must be '$BAKED' for this image (one image per provider)"
valid MAUDE_AGENT_CELL_URL '^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$' \
  || die "MAUDE_AGENT_CELL_URL is required: an http(s) URL with no credentials, query or fragment"
valid MAUDE_AGENT_SESSION '^[A-Za-z0-9_-]{8,64}$' \
  || die "MAUDE_AGENT_SESSION is required: 8-64 characters of [A-Za-z0-9_-]"
# The session id is the one free-form token the starter passes. A key where an id belongs is a
# mis-wired starter, and the id is handed to the agent's shell like everything else: refuse by name.
case "$MAUDE_AGENT_SESSION" in
  sk-* | AIza* | *-api[0-9][0-9]-*) die "MAUDE_AGENT_SESSION looks like a key, not a session id" ;;
esac
if [ -n "${MAUDE_AGENT_PORT+x}" ]; then
  valid MAUDE_AGENT_PORT '^[0-9]{1,5}$' && [ "$MAUDE_AGENT_PORT" -ge 1 ] && [ "$MAUDE_AGENT_PORT" -le 65535 ] \
    || die "MAUDE_AGENT_PORT must be a port number"
fi
[ "${MAUDE_NO_EGRESS:-}" = "1" ] || die "MAUDE_NO_EGRESS=1 is required"
# The subprocess env scrub is the second layer under the placeholder (bubblewrap hides the
# env from the agent's tool subprocesses; B0: it works in the Cloudflare microVM). The agent
# entry turns it on in the ADAPTER's env itself, after its own scrub, so the starter need not
# pass it; if it does, it must say 1. It is not forwarded: the entry reads an exact list.
if [ -n "${CLAUDE_CODE_SUBPROCESS_ENV_SCRUB+x}" ]; then
  [ "$CLAUDE_CODE_SUBPROCESS_ENV_SCRUB" = "1" ] || die "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, when set, must be 1"
fi

eval "keyval=\${$KEYVAR:-}"
if [ -n "$keyval" ] && [ "$keyval" != "$PLACEHOLDER" ]; then
  # Name the problem, never the value.
  case "$keyval" in
    sk-* | AIza* | *-api[0-9][0-9]-* | ????????????????????????????????*)
      die "$KEYVAR holds what looks like a real key. It must be exactly the placeholder: the key lives at the egress gate" ;;
    *)
      die "$KEYVAR must be exactly the placeholder '$PLACEHOLDER'" ;;
  esac
fi

# ------------------------------------------------------------------- exec
HOME_DIR=$(mktemp -d /tmp/agent-home.XXXXXX)

# The image constants the agent entry reads (apps/studio/agent-mode/env.ts). Besides its
# own names, the only MAUDE_* names it takes are path pointers. It turns everything else it
# needs on itself (the provider's internal base URL, the subprocess scrub, update and
# telemetry off in the adapter's env) and drops any other variable, so nothing more is
# passed: a constant here that the entry does not read is dead, and one it reads as a
# credential (ANTHROPIC_*, CODEX_*, ...) would refuse the boot.
case "$(uname -m)" in aarch64 | arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac
PROVIDER_ENV="MAUDE_ACP_RUNTIME=/usr/local/bin/node"
case "$BAKED" in
  claude)
    PROVIDER_ENV="$PROVIDER_ENV MAUDE_CLAUDE_BIN=$HERE/node_modules/@anthropic-ai/claude-agent-sdk-linux-$ARCH/claude MAUDE_ACP_ADAPTER_ENTRY=$HERE/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js" ;;
  codex | gemini)
    # Found by package name through node_modules/.bin on PATH. The vendor wiring (base
    # URL, CODEX_HOME) is the entry's, Task 3.1.
    ;;
esac

[ "$#" -gt 0 ] || die "no command (the image's CMD runs maude-agent)"

# Values are single tokens (names, URLs, ids, paths without spaces), so word-splitting is
# intended for $PROVIDER_ENV only; everything else is quoted.
# shellcheck disable=SC2086
set -- env -i \
  "PATH=/opt/maude/bin:$HERE/node_modules/.bin:/usr/local/bin:/usr/bin:/bin" \
  "HOME=$HOME_DIR" LANG=C.UTF-8 \
  "MAUDE_AGENT_PROVIDER=$MAUDE_AGENT_PROVIDER" \
  "MAUDE_AGENT_CELL_URL=$MAUDE_AGENT_CELL_URL" \
  "MAUDE_AGENT_SESSION=$MAUDE_AGENT_SESSION" \
  ${MAUDE_AGENT_PORT:+"MAUDE_AGENT_PORT=$MAUDE_AGENT_PORT"} \
  MAUDE_NO_EGRESS=1 \
  "$KEYVAR=$PLACEHOLDER" \
  $PROVIDER_ENV \
  "$@"
exec "$@"
