# Maude tenant cell — Cloud Phase 5 Task 2, rebuilt in Cloud Phase 15.
#
# A CELL IS THE SAME SERVER AS THE HUB (DDR-195), so it is now literally the
# same image plus the things that make it a tenant: a boot-time containment
# assertion, R2 rehydrate, and tenant scoping.
#
# It used to be an independent `oven/bun:1-alpine` build with its own frozen
# install. That image had never been built, and could not be: `better-sqlite3`
# is not Bun-compatible (DDR-052 — the reason the hub runtime is Node), so its
# install script failed under Bun and would have failed to LOAD even if it had
# compiled. Deriving from the hub image removes the second dependency tree
# entirely, which also removes the class of bug where a cell and a hub disagree
# about what they are running.
#
#   docker build --build-arg HUB_IMAGE=<hub tag> -f infra/cell/Dockerfile .
#
# CI builds the hub first and passes the tag it just pushed.
ARG HUB_IMAGE=ghcr.io/1agh/maude-hub:latest

# ---- the build-uid helper (V1 gate — .ai/plans/notes/cell-build-worker-isolation.md T2/T4) ----
#
# A canvas build parses source a co-member wrote. In a cell every secret-holding process runs as
# `node`, so the build runs as `canvasbuild` instead: `run-as-builder` switches to that ONE fixed
# uid (compiled in — no argument chooses it), clears every capability, sets no-new-privs, installs
# a default-deny seccomp ALLOWLIST (no socket of any family, no io_uring, native ABI only) and execs
# the worker. Static, so it carries no library search path a build could influence.
#
# File capabilities, not setuid: the binary can switch uid and gid and nothing else, it is never
# root, and the image holds no setuid file at all (stripped below, asserted by
# assert-containment.sh). Under a container started with `no-new-privileges` the kernel ignores the
# capabilities and every canvas build fails closed (T8 canary decides helper vs broker).
FROM debian:bookworm-slim AS build-helper
RUN apt-get update \
  && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev \
  && rm -rf /var/lib/apt/lists/*
COPY infra/cell/run-as-builder.c /src/run-as-builder.c
RUN mkdir -p /out \
  && gcc -O2 -Wall -Wextra -Werror -static -o /out/run-as-builder /src/run-as-builder.c -l:libseccomp.a \
  && /out/run-as-builder --print-filter > /out/filter.pfc

FROM ${HUB_IMAGE} AS runtime

USER root

# git: autosave IS git in a cell (DDR-195 §3) — inherited from the hub image
# since Cloud Phase 16, asserted here so a hub image that loses it fails the
# cell build rather than the tenant's history.
RUN command -v git >/dev/null || (echo "cell: the hub image has no git" >&2; exit 1)

# THE CONTAINMENT INVARIANT IS AN IMAGE PROPERTY (DDR-193 §2).
#
# A cell that merely *chooses* not to render tenant TSX is one config mistake
# away from rendering it; a cell with no browser in it cannot, whatever the
# config says. CI enforces the dependency half at review time, the entrypoint
# re-checks at boot so a hand-modified image also fails loud, and this asserts
# it at BUILD time so a bad base image never becomes an artifact.
#
# The names live in the script, not here: the CI gate refuses ANY Dockerfile
# whose RUN/COPY/ADD lines mention a browser and cannot distinguish an install
# from an assertion. Keeping this file free of them means that gate never needs
# an exception — and a guard that had to be loosened once gets loosened again.
COPY infra/cell/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# The working set. Ephemeral by design — durability is replication to R2 plus
# rehydrate-on-boot, which is the same code path as the restore drill and is
# therefore exercised on every single wake rather than once a quarter.
#
# Ownership before VOLUME: post-VOLUME filesystem changes are discarded, and a
# fresh named volume inherits the image's ownership. Getting this wrong for
# /repo crash-looped the hub on `EACCES` during Phase 16.
# cloudflared — the cell's OUTBOUND ingress (Cloud Phase 25, 2026-08-03).
#
# The Durable-Object → container port link proved to be the platform's single
# point of failure: it broke account-wide while every container it had started
# kept running healthily (RCA in .ai/archive/logs/rca/). cloudflared inverts
# the direction — the cell dials OUT to the Cloudflare edge and traffic
# reaches the hub through the tunnel, so nothing user-facing depends on that
# link again. It runs ONLY when MAUDE_TUNNEL_TOKEN is set (a platform cell);
# a self-hosted hub never starts it. It is not a browser; the containment
# guards are unaffected.
ADD https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 /usr/local/bin/cloudflared
RUN chmod 755 /usr/local/bin/cloudflared

# The build uid (V1 T2). Its own group, not in `node`'s: it cannot run the helper again (0750
# root:node), read node's home or the hub's data, or signal any process but its own.
RUN groupadd --gid 10002 canvasbuild \
  && useradd --uid 10002 --gid 10002 --no-create-home --home-dir /nonexistent \
       --shell /usr/sbin/nologin canvasbuild
COPY --from=build-helper --chown=root:node --chmod=0750 /out/run-as-builder /usr/local/libexec/maude/run-as-builder

# No setuid or setgid file in a cell: `su`, `passwd`, `mount` and the rest come with the base image
# and nothing here uses them. The helper's two capabilities are the image's only privilege.
RUN find / -xdev -type f -perm /6000 -exec chmod ug-s {} + \
  && chmod 0700 /home/node

# /data is the hub's alone (0700): the DB files are created with umask 022, so the directory is
# what keeps them from `canvasbuild`. /repo stays traversable — the build reads the design root.
RUN mkdir -p /data /repo && chown -R node:node /data /repo && chmod 0700 /data

# Capabilities LAST: a later chown or chmod of the file would clear them. `setcap` is installed for
# this one step and removed with it, and the containment assertion runs while it can still read
# the result.
COPY infra/cell/assert-containment.sh /tmp/assert-containment.sh
RUN apt-get update \
  && apt-get install -y --no-install-recommends libcap2-bin \
  && setcap cap_setuid,cap_setgid=ep /usr/local/libexec/maude/run-as-builder \
  && sh /tmp/assert-containment.sh \
  && apt-get purge -y --auto-remove libcap2-bin \
  && rm -rf /var/lib/apt/lists/* /tmp/assert-containment.sh
VOLUME ["/data", "/repo"]

USER node

ENV NODE_ENV=production \
    DATA_DIR=/data \
    MAUDE_REPO_DIR=/repo \
    PORT=1234 \
    HUB_WORKSPACE_MODE=1 \
    MAUDE_WORKSPACE_MODE=1 \
    MAUDE_BUILD_AS=/usr/local/libexec/maude/run-as-builder \
    MAUDE_NO_AUTOBUILD=1

EXPOSE 1234

# A cell that cannot answer /health is a cell the router should not send to.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:1234/health > /dev/null 2>&1 || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/app/entrypoint.sh"]
