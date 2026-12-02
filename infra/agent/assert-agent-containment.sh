#!/bin/sh
# BUILD-TIME containment assertion for the agent sidecar image — DDR-253, Task 2.1.
#
# The agent image is the opposite of the cell and of the render service, and it
# holds that line the same three ways (infra/cell/assert-containment.sh is the
# model; do not touch it):
#   1. HERE, at image build time, so a bad base image or a server that still
#      carries the cell's secrets never becomes an artifact;
#   2. scripts/check-agent-image.sh, which runs this against the BUILT image and
#      first proves this script can go red (a gate that cannot is not a gate);
#   3. infra/agent/entrypoint.sh, at boot, for the env half.
#
# WHAT IT ASSERTS
#   - No browser and no renderer (the render service is the one image that has
#     one, DDR-230): an agent that could render tenant TSX would be the cell's
#     DDR-193 §2 line crossed from the other side.
#   - No `cloudflared`: the sidecar has no tunnel and no way to dial out.
#   - No second network client in the agent's shell (curl, wget, nc, dig, ssh):
#     the egress gate is the only way out, and the agent is not handed a spare.
#   - None of the CELL's secret vocabulary in the server binary or the plugin
#     text. The sidecar's server is a variant that does not contain the cell's
#     credential code, the way `--cloud` removes the desktop's (check-cloud-
#     binary.sh). A plain studio server holds these strings and is REFUSED here.
#   - The agent adapter IS present and its native binary is executable: a
#     containment check that passes on an empty image proves nothing.
#   - The agent's uid can write nothing under /opt, and no setuid file survives
#     (agent runtime config, hooks and plugin text are read-only to it, A-S1).
#
# Parameters are arguments to the check, never to the product: AGENT_ROOT (the
# tree to inspect, default /) and AGENT_PROVIDER (default: the baked file).
set -eu

ROOT="${AGENT_ROOT:-/}"
ROOT="${ROOT%/}"
fail=0
bad() { echo "[agent-containment] FAIL: $*" >&2; fail=1; }
ok() { echo "[agent-containment] ok: $*"; }

PROVIDER="${AGENT_PROVIDER:-$(cat "$ROOT/opt/agent/provider" 2>/dev/null || true)}"
case "$PROVIDER" in
  claude | codex | gemini) ;;
  *) bad "no valid provider (AGENT_PROVIDER or $ROOT/opt/agent/provider): '$PROVIDER'"; exit 1 ;;
esac

# A scan of the whole tree, minus the kernel's views of it.
scan() { # scan <find args...>
  find "${ROOT:-/}" \( -path "$ROOT/proc" -o -path "$ROOT/sys" -o -path "$ROOT/dev" \) -prune -o "$@" -print 2>/dev/null
}

# ---- 1. no browser, no renderer ------------------------------------------------
hits=$(scan \( -name 'playwright*' -o -name 'puppeteer*' -o -name 'ms-playwright' -o -name 'pw-browsers' \
  -o -name 'agent-browser*' -o -name 'chromium*' -o -name 'google-chrome*' -o -name 'chrome-headless-shell*' \
  -o -name 'headless_shell' -o -name 'firefox' -o -name 'firefox-esr' \) | head -20)
if [ -n "$hits" ]; then
  bad "a browser or renderer is in this image (DDR-193 §2, DDR-230):"
  echo "$hits" >&2
else
  ok "no browser, no renderer"
fi

# ---- 2. no tunnel ---------------------------------------------------------------
hits=$(scan -name 'cloudflared*' | head -5)
if [ -n "$hits" ]; then
  bad "cloudflared is in this image (the sidecar has no tunnel):"
  echo "$hits" >&2
else
  ok "no cloudflared"
fi

# ---- 3. no spare network client in the agent's shell ---------------------------
spare=""
for d in usr/local/bin usr/bin bin usr/sbin sbin; do
  for b in curl wget nc ncat netcat dig nslookup host ssh scp telnet ftp; do
    [ -e "$ROOT/$d/$b" ] && spare="$spare $d/$b"
  done
done
if [ -n "$spare" ]; then
  bad "network clients the agent's shell could use around the egress gate:$spare"
else
  ok "no spare network client"
fi

# ---- 4. none of the cell's secret vocabulary in OUR files ----------------------
# Scoped to the server binary and the plugin text — the files this repo wrote.
# The vendor's packages under /opt/agent/node_modules are third-party and are
# covered by the frozen lockfile, not by a grep that would trip on any crypto
# library naming a TLS key schedule. This script and the entrypoint are excluded
# from the scan: this one has to NAME the strings.
SENTINELS="MAUDE_S3_SECRET_ACCESS_KEY deriveSecret HUB_SECRET MAUDE_PROJECT_TOKEN_KEY MAUDE_TUNNEL_TOKEN CELL_SECRET_MASTER"
found=""
for s in $SENTINELS; do
  for d in opt/maude; do
    [ -d "$ROOT/$d" ] || continue
    if grep -rqaF --exclude=assert-agent-containment.sh -e "$s" "$ROOT/$d" 2>/dev/null; then
      found="$found $s($d)"
    fi
  done
done
if [ -n "$found" ]; then
  bad "the cell's secret vocabulary is in the sidecar's own files:$found
      The sidecar runs the agent entry (agent-main.ts), not a studio server; a studio server carries these."
else
  ok "no cell secret vocabulary in the server or the plugin text"
fi
[ -e "$ROOT/opt/maude/bin/maude-agent" ] || bad "opt/maude/bin/maude-agent is missing"

# ---- 5. the adapter IS here ----------------------------------------------------
NM="$ROOT/opt/agent/node_modules"
case "$PROVIDER" in
  claude)
    need_files="$NM/@agentclientprotocol/claude-agent-acp/dist/index.js"
    need_exec="$NM/@anthropic-ai/claude-agent-sdk-linux-x64/claude" ;;
  codex)
    need_files="$NM/@agentclientprotocol/codex-acp/package.json"
    need_exec="" ;;
  gemini)
    need_files="$NM/@google/gemini-cli/package.json"
    need_exec="" ;;
esac
missing=""
for f in $need_files; do [ -f "$f" ] || missing="$missing ${f#"$ROOT"/}"; done
# The vendor's native binary is arch-specific: accept either arch's package.
if [ -n "$need_exec" ]; then
  alt=$(printf '%s' "$need_exec" | sed 's/linux-x64/linux-arm64/')
  if [ ! -x "$need_exec" ] && [ ! -x "$alt" ]; then missing="$missing ${need_exec#"$ROOT"/}"; fi
fi
if [ "$PROVIDER" = codex ]; then
  c=$(find "$NM/@openai" -maxdepth 6 -type f -name codex -perm -u+x 2>/dev/null | head -1)
  [ -n "$c" ] || missing="$missing node_modules/@openai/codex-linux-*/vendor/*/bin/codex"
fi
if [ -n "$missing" ]; then
  bad "the $PROVIDER adapter is not in this image:$missing"
else
  ok "the $PROVIDER adapter and its native binary are present"
fi
for t in bwrap socat tini git node; do
  found_t=""
  for d in usr/local/bin usr/bin bin; do [ -x "$ROOT/$d/$t" ] && found_t=1; done
  [ -n "$found_t" ] || bad "$t is missing (Claude's env scrub needs bubblewrap and socat; the rest run the agent)"
done

# ---- 6. read-only to the agent, no setuid --------------------------------------
w=$(find "$ROOT/opt" ! -type l \( -perm -020 -o -perm -002 \) 2>/dev/null | head -5)
if [ -n "$w" ]; then
  bad "group- or world-writable paths under /opt (the agent's uid could rewrite them):"
  echo "$w" >&2
else
  ok "nothing under /opt is writable by the agent"
fi
if [ "$(id -u)" = 0 ]; then
  o=$(find "$ROOT/opt" ! -user root 2>/dev/null | head -5)
  if [ -n "$o" ]; then
    bad "paths under /opt not owned by root:"
    echo "$o" >&2
  fi
fi
if [ "$ROOT" = "" ]; then
  s=$(find / -xdev -type f \( -perm -4000 -o -perm -2000 \) 2>/dev/null | head -5)
  if [ -n "$s" ]; then
    bad "setuid/setgid files survive (the agent's shell could become root):"
    echo "$s" >&2
  else
    ok "no setuid or setgid file"
  fi
fi

# ---- 7. the agent cannot rewrite its own runtime config (S2 B-2) ----------------
# The agent's HOME and CODEX_HOME are its own, so a hook, an MCP server or a `notify` program written there
# would persist for the session. What outranks those layers is root-owned config under /etc, and it must be
# present, not writable by anyone but root, and carry the locks. The CLIs' own behaviour under those locks is
# proved by the conformance probe (scripts/check-agent-image.sh), which plants each rewrite and watches.
case "$PROVIDER" in
  claude)
    cfg_dirs="etc/claude-code"
    cfg_files="etc/claude-code/managed-settings.json"
    locks='"allowManagedHooksOnly": true|"allowedMcpServers": \[\]|"allowManagedMcpServersOnly": true|"strictPluginOnlyCustomization"|"disableBypassPermissionsMode": "disable"|"CLAUDE_CODE_DISABLE_BACKGROUND_TASKS": "1"|"BASH_ENV": ""' ;;
  codex)
    cfg_dirs="etc/codex"
    cfg_files="etc/codex/config.toml etc/codex/managed_config.toml etc/codex/requirements.toml"
    locks='^allow_managed_hooks_only = true$|^\[mcp_servers\]$|^notify = ' ;;
  gemini)
    cfg_dirs="etc/gemini-cli"
    cfg_files="etc/gemini-cli/settings.json"
    locks='"mcpServers": \{\}|"hooksConfig"|"discoveryCommand": ""|"allowed": \["maude-no-mcp-server"\]' ;;
esac
cfg_bad=""
for f in $cfg_files; do
  [ -f "$ROOT/$f" ] || { cfg_bad="$cfg_bad missing:$f"; continue; }
  if [ -n "$(find "$ROOT/$f" ! -type l \( -perm -020 -o -perm -002 \) 2>/dev/null)" ]; then cfg_bad="$cfg_bad writable:$f"; fi
done
for d in $cfg_dirs; do
  if [ -n "$(find "$ROOT/$d" -maxdepth 0 \( -perm -020 -o -perm -002 \) 2>/dev/null)" ]; then cfg_bad="$cfg_bad writable-dir:$d"; fi
done
if [ "$(id -u)" = 0 ]; then
  for p in $cfg_dirs $cfg_files; do
    [ -e "$ROOT/$p" ] && [ -n "$(find "$ROOT/$p" -maxdepth 0 ! -user root 2>/dev/null)" ] && cfg_bad="$cfg_bad not-root:$p"
  done
fi
while IFS= read -r p; do
  [ -n "$p" ] || continue
  hit=""
  for f in $cfg_files; do
    [ -f "$ROOT/$f" ] && grep -Eq -e "$p" "$ROOT/$f" 2>/dev/null && hit=1
  done
  [ -n "$hit" ] || cfg_bad="$cfg_bad lock-missing:$p"
done <<EOF
$(printf '%s' "$locks" | tr '|' '\n')
EOF
if [ -n "$cfg_bad" ]; then
  bad "the agent's runtime config is not locked (S2 B-2):$cfg_bad"
else
  ok "the $PROVIDER runtime config is root-owned, read-only and carries the hook/MCP locks"
fi

if [ "$fail" -ne 0 ]; then
  echo "[agent-containment] REFUSED — the sidecar must hold no secret, no browser and no way around the egress gate." >&2
  exit 1
fi
echo "[agent-containment] asserted — $PROVIDER sidecar image is contained"
