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
# (/opt/plugins), the adapter and the server (/opt/agent, /opt/maude) are all
# root-owned and not writable by that uid, and setuid binaries are stripped so
# the agent's shell has no way to become root. The only writable paths are /work
# (the scratch checkout) and the per-boot HOME under /tmp.

ARG NODE_IMAGE=node:24.13.0-bookworm-slim@sha256:4660b1ca8b28d6d1906fd644abe34b2ed81d15434d26d845ef0aced307cf4b6f
ARG BUN_IMAGE=oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895
# `build` compiles the real server (below). `stub` is for scripts/check-agent-image.sh
# --stub-server ONLY: it lets the rest of the image be verified before the agent
# variant of the server exists (Task 2.3), and it is recorded in an image label so a
# stub image can never be published (agent-image.yml refuses anything but `build`).
ARG SERVER_SOURCE=build

# ---- Stage 1: the compiled server --------------------------------------------
# Same shape as the hub image's studio-build stage: a Bun compile of apps/studio,
# frozen install, the committed client + runtime bundles reused verbatim.
#
# HOW CI PRODUCES IT. There is no separate CI step: this stage IS the build, run
# by agent-image.yml's gate job (and by scripts/check-agent-image.sh locally). It
# is not taken from the npm package `@1agh/maude-linux-x64`, because that is
# published by build-binaries.yml from the same tag, in parallel — an image built
# in the same run would race it — and because the sidecar needs the AGENT variant
# of the server (Task 2.3), which the npm binary is not.
FROM ${BUN_IMAGE} AS server-build
WORKDIR /build/apps/studio
COPY apps/studio/package.json apps/studio/bun.lock ./
# DDR-176 — patchedDependencies resolve relative to this package.
COPY patches /build/patches
RUN bun install --frozen-lockfile --ignore-scripts
COPY apps/studio ./
# The studio reaches a few siblings at compile time (see the hub image's
# studio-build stage). Whole directories rather than the hub's file-by-file list:
# that list is policed by apps/studio/test/dockerfile-bundler-copies.test.mjs for
# the cell's import graph, and the agent variant's graph is different and will
# keep changing while Task 2.3 lands. Nothing copied here is shipped: only the
# compiled binary leaves this stage.
COPY cli /build/cli
COPY apps/hub/src /build/apps/hub/src
COPY plugins/design/templates /build/plugins/design/templates
ARG TARGETARCH
# Which server to compile. Task 2.3 adds the agent-mode build variant; until it
# lands there is no variant flag, so the defaults compile the plain release server.
# THE CONTAINMENT GATE (assert-agent-containment.sh) is what decides whether the
# result may ship: a plain server holds the cell's secret vocabulary and is
# REFUSED there. When 2.3 lands, set these two defaults to its flag and output.
ARG SERVER_BUILD_ARGS=""
ARG SERVER_OUT_PREFIX="maude-"
# `rm -f dist/maude-*` first and the binary taken by its exact name — a build
# context routinely carries binaries for platforms somebody last built (the
# stale-ELF crash the hub Dockerfile documents).
RUN rm -f dist/maude-* \
 && case "${TARGETARCH:-amd64}" in \
      amd64) T=bun-linux-x64; S=linux-x64 ;; \
      arm64) T=bun-linux-arm64; S=linux-arm64 ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
 && MAUDE_SKIP_RUNTIME_BUILD=1 \
      bun run build.ts --release --target="${T}" ${SERVER_BUILD_ARGS} \
 && test -f "dist/${SERVER_OUT_PREFIX}${S}" \
 && mv "dist/${SERVER_OUT_PREFIX}${S}" /build/maude-server \
 && chmod 0555 /build/maude-server

# The stand-in for verification runs (see SERVER_SOURCE). Not a server: it prints
# one line and exits, so nothing can mistake it for one.
FROM ${NODE_IMAGE} AS server-stub
RUN mkdir -p /build && printf '#!/bin/sh\necho "maude-server STUB: verification image, not a server" >&2\nexit 70\n' > /build/maude-server \
 && chmod 0555 /build/maude-server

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
 && mkdir -p /work /opt/maude/bin /opt/plugins \
 && chown agent:agent /work

COPY --from=agent-deps /opt/agent/node_modules /opt/agent/node_modules
COPY --from=server /build/maude-server /opt/maude/bin/maude-server
# The bundled design plugin's text. Read-only to the agent (A-S1): a prompt-injected
# tool call cannot rewrite the instructions the next turn will load.
COPY plugins/design /opt/plugins/design
# The self-host skill walks an operator through deploying a hub and names the
# operator credentials (HUB_SECRET, the S3 pair) in its prose. It has no use in a
# sidecar, and the containment gate refuses those names in the plugin text.
RUN rm -rf /opt/plugins/design/skills/self-host
# Vendor runtime config: auto-update and telemetry off, in the one place the
# agent's shell cannot rewrite. Only this provider's tree is copied.
COPY infra/agent/config/${PROVIDER}/ /etc/
COPY infra/agent/entrypoint.sh infra/agent/assert-agent-containment.sh /opt/agent/
# The provider this image was built for. The entrypoint refuses any other, which
# is what makes "one image per provider" a property rather than a convention.
RUN printf '%s\n' "${PROVIDER}" > /opt/agent/provider \
 && chown -R root:root /opt \
 && chmod -R go-w /opt \
 && chmod 0555 /opt/agent/entrypoint.sh /opt/agent/assert-agent-containment.sh /opt/maude/bin/maude-server \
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
CMD ["/opt/maude/bin/maude-server", "--agent"]
