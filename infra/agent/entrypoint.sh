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
STARTER="MAUDE_AGENT_PROVIDER MAUDE_AGENT_CELL_URL MAUDE_AGENT_SESSION_ID MAUDE_NO_EGRESS CLAUDE_CODE_SUBPROCESS_ENV_SCRUB $KEYVAR"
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
valid MAUDE_AGENT_SESSION_ID '^[A-Za-z0-9_-]{8,128}$' \
  || die "MAUDE_AGENT_SESSION_ID is required: 8-128 characters of [A-Za-z0-9_-]"
[ "${MAUDE_NO_EGRESS:-}" = "1" ] || die "MAUDE_NO_EGRESS=1 is required"
# The scrub is the second layer under the placeholder: bubblewrap hides the env from
# the agent's tool subprocesses (B0: works in the Cloudflare microVM).
[ "${CLAUDE_CODE_SUBPROCESS_ENV_SCRUB:-}" = "1" ] || die "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 is required"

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

# The per-provider part of the image constants. The adapter finds the vendor's
# own binary through the variable the catalog names (apps/studio/acp/agents/
# catalog.ts `agentBinEnv`).
case "$(uname -m)" in aarch64 | arm64) ARCH=arm64; TRIPLE=aarch64-unknown-linux-musl ;; *) ARCH=x64; TRIPLE=x86_64-unknown-linux-musl ;; esac
case "$BAKED" in
  claude)
    # The Anthropic base URL is the egress gate's plain-HTTP internal host
    # (B0: `anthropic.internal`); the gate adds the key. TLS never starts here.
    PROVIDER_ENV="ANTHROPIC_BASE_URL=http://anthropic.internal CLAUDE_CODE_EXECUTABLE=$HERE/node_modules/@anthropic-ai/claude-agent-sdk-linux-$ARCH/claude" ;;
  codex)
    PROVIDER_ENV="CODEX_PATH=$HERE/node_modules/@openai/codex-linux-$ARCH/vendor/$TRIPLE/bin/codex" ;;
  gemini)
    PROVIDER_ENV="" ;;
esac

[ "$#" -gt 0 ] || die "no command (the image's CMD starts maude-server --agent)"

# Values are single tokens (names, URLs, ids), so word-splitting is intended for
# $PROVIDER_ENV only; everything else is quoted.
# shellcheck disable=SC2086
set -- env -i \
  "PATH=/opt/maude/bin:$HERE/node_modules/.bin:/usr/local/bin:/usr/bin:/bin" \
  "HOME=$HOME_DIR" LANG=C.UTF-8 NO_PROXY=localhost,127.0.0.1 \
  DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DO_NOT_TRACK=1 \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  "MAUDE_AGENT_ROOT=$HERE" MAUDE_AGENT_PLUGINS=/opt/plugins MAUDE_AGENT_WORKDIR=/work \
  "MAUDE_AGENT_PROVIDER=$MAUDE_AGENT_PROVIDER" \
  "MAUDE_AGENT_CELL_URL=$MAUDE_AGENT_CELL_URL" \
  "MAUDE_AGENT_SESSION_ID=$MAUDE_AGENT_SESSION_ID" \
  MAUDE_NO_EGRESS=1 CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 \
  "$KEYVAR=$PLACEHOLDER" \
  $PROVIDER_ENV \
  "$@"
exec "$@"
