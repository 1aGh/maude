# maude-agent — the agent sidecar image of a cloud cell (DDR-253, Task 2.1).
#
# ONE IMAGE PER PROVIDER (B0 decision 4). The Claude image never pays for Codex's
# 467 MB or Gemini's 105 MB:
#
#   docker build -f infra/agent/Dockerfile --build-arg PROVIDER=claude \
#     -t ghcr.io/1agh/maude-agent-claude:<tag> .
#
# WHAT THIS IMAGE IS NOT. It is not the cell, it holds no secret, and it has no
# browser. The person's key and the agent token never enter it: the egress gate
# (the agent Worker's outbound handler on Cloudflare) adds them on the way out,
# because everything in this container's env is readable by the agent's own tool
# shell (B0, measured: /proc/1/environ). So the entrypoint accepts an EXACT env
# allow-list and refuses to boot on anything else. The three properties are held
# in three places on purpose, the way the cell's containment is (DDR-193 §2):
#   1. infra/agent/assert-agent-containment.sh — at BUILD time, below, and again
#      by scripts/check-agent-image.sh against the built image;
#   2. infra/agent/entrypoint.sh — at BOOT, so a hand-modified image fails loud;
#   3. scripts/test/agent-entrypoint.test.mjs — the allow-list as test cases.
#
# SUPPLY CHAIN (S1 D-S10).
#   - Base images are pinned by DIGEST. A bump is a reviewed change; the tag in
#     front of the digest is only for the human reading this.
#   - The agent packages are installed FROZEN: infra/agent/<provider>/package.json
#     names exact versions and the committed package-lock.json is what `npm ci`
#     resolves, never a fresh resolution at build time (the hub rule, apps/hub/
#     Dockerfile). `--ignore-scripts` throughout: B0 started all three providers'
#     adapters (ACP `initialize`) from an `--ignore-scripts` install. The only
#     install scripts in the closure are Gemini's optional `node-pty` and
#     `keytar`; without them the CLI falls back to a plain pipe and a file
#     credential store, neither of which this image uses.
#   - The compiled server comes from the committed apps/studio/bun.lock (frozen).
#   - apt packages (tini, git, bubblewrap, socat) are the base distro's, outside
#     the lockfile rule, exactly like the hub image's.
#   - Vendor auto-update and telemetry are OFF: in /etc (read-only, below) and as
#     image constants in the entrypoint's `env -i`.
#
# THE READ-ONLY LINE (S1 A-S1). The agent runs as uid 10001. The agent runtime
# config (/etc/claude-code, /etc/codex, /etc/gemini-cli), the plugin text
# (/opt/maude/plugins), the adapter and the server (/opt/agent, /opt/maude) are all
# root-owned and not writable by that uid, and setuid binaries are stripped so
# the agent's shell has no way to become root. The only writable paths are /work
# (the scratch checkout), the per-boot HOME under /tmp and /var/lib/maude-agent
# (the agent entry's own state: Codex's CODEX_HOME, which must sit where the Linux
# permission profile does not mask it; /tmp, /home and the credential folders are).
#
# WHAT THE AGENT CAN WRITE IS NOT WHERE THE LOCKS LIVE (S2 B-2). Its HOME and CODEX_HOME are its own, so a
# hook, an MCP server, a Codex `notify` or a Gemini tool-discovery command written there would persist for
# the session and see every later prompt. Each vendor has a layer that outranks the user's, and the image
# owns it as root: Claude's managed settings, Codex's managed_config.toml + requirements.toml, Gemini's
# system settings (the agent entry points Gemini at THAT file, not the copy in HOME). The conformance probe
# plants each rewrite from the agent's uid and fails the gate if any of it fires.

ARG NODE_IMAGE=node:24.13.0-bookworm-slim@sha256:4660b1ca8b28d6d1906fd644abe34b2ed81d15434d26d845ef0aced307cf4b6f
ARG BUN_IMAGE=oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895
# `build` compiles the real agent entry (below). `stub` is for scripts/check-agent-image.sh
# --stub-server ONLY: it lets the rest of the image be verified while the entry is not
# on the base yet, and it is recorded in an image label so a stub image can never be
# published (agent-image.yml refuses anything but `build`).
ARG SERVER_SOURCE=build

# ---- Stage 1: the compiled agent entry ----------------------------------------
# Agent mode is its OWN entry (apps/studio/agent-main.ts, Task 2.3), compiled by
# apps/studio/scripts/build-agent.sh into dist-agent/maude-agent. It is deliberately
# not a flag of the desktop or cloud server binary (those must never contain agent
# code), and it is not `maude-server`: the cell's credential code is not in its import
# graph, which assert-agent-containment.sh checks on the binary itself.
#
# PLACEHOLDER UNTIL 2.3 IS MERGED. On a base without apps/studio/scripts/build-agent.sh
# this stage stops with a message saying so (and `--stub-server` verifies the rest).
#
# HOW CI PRODUCES IT. There is no separate CI step: this stage IS the build, run by
# agent-image.yml's gate job (and by scripts/check-agent-image.sh locally), frozen from
# the committed apps/studio/bun.lock. It is not taken from the npm package
# `@1agh/maude-linux-x64`: that is the desktop server, and it is published by
# build-binaries.yml from the same tag, in parallel — an image built in the same run
# would race it.
FROM ${BUN_IMAGE} AS server-build
WORKDIR /build/apps/studio
COPY apps/studio/package.json apps/studio/bun.lock ./
# DDR-176 — patchedDependencies resolve relative to this package.
COPY patches /build/patches
RUN bun install --frozen-lockfile --ignore-scripts
COPY apps/studio ./
# The entry may reach siblings of apps/studio at compile time (cli/lib, the hub's
# pure modules). Whole directories rather than the hub's file-by-file list, which is
# policed by a test against the CELL's import graph. Nothing copied here is shipped:
# only the compiled binary leaves this stage.
COPY cli /build/cli
COPY apps/hub/src /build/apps/hub/src
COPY plugins/design/templates /build/plugins/design/templates
ARG TARGETARCH
# `rm -rf dist-agent` first: a build context routinely carries a binary somebody built
# for another platform (the stale-ELF crash the hub Dockerfile documents).
RUN rm -rf dist-agent \
 && test -f scripts/build-agent.sh \
    || { echo "server-build: apps/studio/scripts/build-agent.sh is missing — agent mode (Task 2.3) is not on this base. Use scripts/check-agent-image.sh --stub-server to verify the rest of the image." >&2; exit 1; } \
 && case "${TARGETARCH:-amd64}" in \
      amd64) T=bun-linux-x64 ;; \
      arm64) T=bun-linux-arm64 ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && bash scripts/build-agent.sh "${T}" \
 && test -f dist-agent/maude-agent \
 && mv dist-agent/maude-agent /build/maude-agent \
 && chmod 0555 /build/maude-agent

# The stand-in for verification runs (see SERVER_SOURCE). Not a server: it prints
# one line and exits, so nothing can mistake it for one.
FROM ${NODE_IMAGE} AS server-stub
RUN mkdir -p /build && printf '#!/bin/sh\necho "maude-agent STUB: verification image, not the agent" >&2\nexit 70\n' > /build/maude-agent \
 && chmod 0555 /build/maude-agent

FROM server-${SERVER_SOURCE} AS server

# ---- Stage 2: the provider's agent packages, frozen ---------------------------
FROM ${NODE_IMAGE} AS agent-deps
ARG PROVIDER
RUN case "${PROVIDER}" in claude|codex|gemini) ;; \
      *) echo "PROVIDER must be claude, codex or gemini (got: '${PROVIDER}')" >&2; exit 1 ;; \
    esac
WORKDIR /opt/agent
COPY infra/agent/${PROVIDER}/package.json infra/agent/${PROVIDER}/package-lock.json ./
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
RUN npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force

# ---- Stage 3: runtime ---------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ARG PROVIDER
ARG SERVER_SOURCE
LABEL maude.agent.server-source="${SERVER_SOURCE}" \
      org.opencontainers.image.source="https://github.com/1aGh/maude" \
      org.opencontainers.image.description="Maude agent sidecar (${PROVIDER}) — runs one person-session next to a cloud cell. Holds no secret."

# tini reaps the processes the agent's shell leaves behind; git because the
# agents shell out to it; bubblewrap + socat because Claude Code refuses to start
# with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 without the first and its sandbox needs
# the second (B0). No curl, no wget, no netcat, no dig: the egress gate is the
# only way out, and the agent should not be handed a second client.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini git ca-certificates bubblewrap socat \
 && rm -rf /var/lib/apt/lists/* \
 # Nothing in this image installs packages at runtime, so the package managers
 # the base ships are surface and nothing else.
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
 && useradd --uid 10001 --create-home --shell /bin/sh agent \
 && mkdir -p /work /opt/maude/bin /opt/maude/plugins /var/lib/maude-agent \
 && chown agent:agent /work /var/lib/maude-agent \
 && chmod 0700 /var/lib/maude-agent

COPY --from=agent-deps /opt/agent/node_modules /opt/agent/node_modules
COPY --from=server /build/maude-agent /opt/maude/bin/maude-agent
# The bundled design plugin's text. Read-only to the agent (A-S1): a prompt-injected
# tool call cannot rewrite the instructions the next turn will load.
COPY plugins/design /opt/maude/plugins/design
# The self-host skill walks an operator through deploying a hub and names the
# operator credentials (HUB_SECRET, the S3 pair) in its prose. It has no use in a
# sidecar, and the containment gate refuses those names in the plugin text.
RUN rm -rf /opt/maude/plugins/design/skills/self-host
# How the compiled agent finds that plugin without any environment variable: the studio's
# path resolution (apps/studio/paths.ts, DDR-045) walks up from the binary
# (/opt/maude/bin/maude-agent) to a directory holding apps/studio/http.ts, then reaches
# plugins/<name> two levels above it. The marker is that anchor and nothing else — an empty
# file, so no studio source ships in this image.
RUN mkdir -p /opt/maude/apps/studio && : > /opt/maude/apps/studio/http.ts
# The compiled entry finds a NON-Claude adapter (codex-acp) the way the studio does: by node resolution
# from that same anchor (apps/studio/acp/probe.ts `resolveAdapterEntry`, which honours the
# MAUDE_ACP_ADAPTER_ENTRY override for Claude's adapter only). One link makes the frozen install at
# /opt/agent/node_modules the package tree the anchor sees; the link is root-owned like everything in /opt.
RUN ln -s /opt/agent/node_modules /opt/maude/node_modules
# Vendor runtime config: auto-update and telemetry off, in the one place the
# agent's shell cannot rewrite. Only this provider's tree is copied.
COPY infra/agent/config/${PROVIDER}/ /etc/
# S2 B-2: root-owned and read-only to the agent, folders included (a writable folder lets a file be replaced
# by rename). These are the layers that outrank what the agent CAN write (its HOME, CODEX_HOME): hooks, MCP
# servers, a Codex `notify`, Gemini discovery commands. Only this provider's folder exists in the image.
RUN for d in /etc/claude-code /etc/codex /etc/gemini-cli; do \
      if [ -e "$d" ]; then chown -R root:root "$d" && chmod -R go-w "$d"; fi; \
    done
COPY infra/agent/entrypoint.sh infra/agent/assert-agent-containment.sh /opt/agent/
# The provider this image was built for. The entrypoint refuses any other, which
# is what makes "one image per provider" a property rather than a convention.
RUN printf '%s\n' "${PROVIDER}" > /opt/agent/provider \
 && chown -R root:root /opt \
 && chmod -R go-w /opt \
 && chmod 0555 /opt/agent/entrypoint.sh /opt/agent/assert-agent-containment.sh /opt/maude/bin/maude-agent \
 && chmod 0444 /opt/agent/provider \
 # No setuid / setgid file survives: the agent's shell must have no way to root.
 && find / -xdev -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} + \
 # The containment assertion, at BUILD time: a bad base image or a server that
 # still carries the cell's secrets never becomes an artifact.
 && AGENT_PROVIDER="${PROVIDER}" sh /opt/agent/assert-agent-containment.sh

USER agent
WORKDIR /work
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/agent/entrypoint.sh"]
CMD ["/opt/maude/bin/maude-agent"]
